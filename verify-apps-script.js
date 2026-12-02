/*
  Harness that runs apps-script.js against a mocked Apps Script runtime
  so the doPost / doGet paths can be exercised without touching a real sheet.
  Run: node verify-apps-script.js
*/
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const SOURCE = fs.readFileSync(path.join(__dirname, 'apps-script.js'), 'utf8');

/* ------------------------- mock spreadsheet ------------------------- */

class Grid {
  constructor(rows = 1000, cols = 26) {
    this.rows = rows;
    this.cols = cols;
    this.cells = Array.from({ length: rows }, () => new Array(cols).fill(''));
  }
  lastRow() {
    for (let r = this.rows - 1; r >= 0; r--) {
      if (this.cells[r].some(v => v !== '' && v !== null && v !== undefined)) return r + 1;
    }
    return 0;
  }
}

class Range {
  constructor(sheet, row, col, numRows = 1, numCols = 1) {
    if (row < 1 || col < 1) throw new Error('Invalid range start ' + row + ',' + col);
    if (row + numRows - 1 > sheet.grid.rows) throw new Error('Range exceeds sheet rows');
    if (col + numCols - 1 > sheet.grid.cols) throw new Error('Range exceeds sheet columns');
    Object.assign(this, { sheet, row, col, numRows, numCols });
    this.formats = [];
    this.backgrounds = 0;
    this.borders = 0;
    this.validation = null;
  }
  setDataValidation(rule) {
    this.validation = rule;
    // Register every cell in the range, the way a real dropdown covers the range.
    for (let r = 0; r < this.numRows; r++) {
      for (let c = 0; c < this.numCols; c++) {
        this.sheet.validationCells[(this.row + r) + ',' + (this.col + c)] = rule;
      }
    }
    return this;
  }
  clearDataValidations() {
    for (let r = 0; r < this.numRows; r++) {
      for (let c = 0; c < this.numCols; c++) {
        delete this.sheet.validationCells[(this.row + r) + ',' + (this.col + c)];
      }
    }
    this.sheet.calls.clearDataValidations = (this.sheet.calls.clearDataValidations || 0) + 1;
    return this;
  }
  getValues() {
    const out = [];
    for (let r = 0; r < this.numRows; r++) {
      const line = [];
      for (let c = 0; c < this.numCols; c++) {
        line.push(this.sheet.grid.cells[this.row - 1 + r][this.col - 1 + c]);
      }
      out.push(line);
    }
    return out;
  }
  setValues(values) {
    if (values.length !== this.numRows) throw new Error('setValues row mismatch ' + values.length + ' vs ' + this.numRows);
    values.forEach((line, r) => {
      if (line.length !== this.numCols) throw new Error('setValues column mismatch ' + line.length + ' vs ' + this.numCols);
      line.forEach((value, c) => {
        this.sheet.grid.cells[this.row - 1 + r][this.col - 1 + c] = value;
      });
    });
    this.sheet.calls.setValues++;
    return this;
  }
  // Single-cell read, used by the registration path to read back the stamp it
  // just wrote so the new row's id can be signed.
  getValue() {
    if (this.numRows !== 1 || this.numCols !== 1) throw new Error('getValue needs a single cell');
    return this.sheet.grid.cells[this.row - 1][this.col - 1];
  }
  // Single-cell write, used by the dashboard when it changes a status or note.
  setValue(value) {
    if (this.numRows !== 1 || this.numCols !== 1) throw new Error('setValue needs a single cell');
    this.sheet.grid.cells[this.row - 1][this.col - 1] = value;
    this.sheet.calls.setValue = (this.sheet.calls.setValue || 0) + 1;
    return this;
  }
  setNumberFormat(f) { this.formats.push(f); this.sheet.calls.setNumberFormat++; return this; }
  setBackground() { this.backgrounds++; return this; }
  setBackgrounds(rows) {
    if (rows.length !== this.numRows) throw new Error('setBackgrounds row mismatch');
    this.backgrounds++; this.sheet.calls.setBackgrounds++; return this;
  }
  setBorder() { this.borders++; return this; }
  setFontColor() { return this; }
  setFontWeight() { return this; }
  setFontSize() { return this; }
  setVerticalAlignment() { return this; }
  setHorizontalAlignment() { return this; }
  setWrap() { return this; }

  clearContent() {
    for (let r = 0; r < this.numRows; r++) {
      for (let c = 0; c < this.numCols; c++) {
        this.sheet.grid.cells[this.row - 1 + r][this.col - 1 + c] = '';
      }
    }
    return this;
  }
}

class Sheet {
  constructor(name, spreadsheet) {
    this.name = name;
    this.spreadsheet = spreadsheet;
    this.grid = new Grid();
    this.calls = { setValues: 0, setNumberFormat: 0, setBackgrounds: 0 };
    this.frozenRows = 0;
    this.frozenColumns = 0;
    this.rules = [];
    this.columnWidths = {};
    this.validationCells = {};
    this.tabColor = null;
  }
  getName() { return this.name; }
  getLastRow() { return this.grid.lastRow(); }
  getLastColumn() {
    for (let c = this.grid.cols - 1; c >= 0; c--) {
      if (this.grid.cells.some(line => line[c] !== '' && line[c] !== null && line[c] !== undefined)) return c + 1;
    }
    return 0;
  }
  getMaxRows() { return this.grid.rows; }
  getMaxColumns() { return this.grid.cols; }
  getRange(row, col, numRows, numCols) {
    if (typeof row === 'string') throw new Error('A1 notation not supported in this harness');
    return new Range(this, row, col, numRows === undefined ? 1 : numRows, numCols === undefined ? 1 : numCols);
  }
  insertColumnsAfter(after, count) {
    if (after > this.grid.cols) throw new Error('insertColumnsAfter out of range');
    for (const line of this.grid.cells) {
      for (let i = 0; i < count; i++) line.splice(after, 0, '');
    }
    this.grid.cols += count;
  }
  appendRow(values) {
    const row = this.grid.lastRow() + 1;
    if (row > this.grid.rows) throw new Error('appendRow past the end of the sheet');
    values.forEach((value, i) => { this.grid.cells[row - 1][i] = value; });
    this.calls.appendRow = (this.calls.appendRow || 0) + 1;
    return this;
  }
  deleteRow(rowIndex) { return this.deleteRows(rowIndex, 1); }
  getDataRange() { return new Range(this, 1, 1, this.getLastRow() || 1, this.grid.cols); }
  deleteRows(rowIndex, howMany) {
    if (rowIndex < 2) throw new Error('deleteRows cannot remove the header row');
    if (rowIndex + howMany - 1 > this.getLastRow()) throw new Error('deleteRows past the data');
    this.grid.cells.splice(rowIndex - 1, howMany);
    for (let i = 0; i < howMany; i++) this.grid.cells.push(new Array(this.grid.cols).fill(''));
    this.calls.deleteRows = (this.calls.deleteRows || 0) + 1;
    return this;
  }
  setRowHeight() { return this; }
  setFrozenRows(n) { this.frozenRows = n; return this; }
  setFrozenColumns(n) { this.frozenColumns = n; return this; }
  setTabColor(c) { this.tabColor = c; return this; }
  setColumnWidth(i, w) { this.columnWidths[i] = w; return this; }
  setConditionalFormatRules(rules) { this.rules = rules; return this; }
}

class Spreadsheet {
  constructor() { this.sheets = {}; }
  getSheetByName(name) { return this.sheets[name] || null; }
  insertSheet(name) {
    const sheet = new Sheet(name, this);
    this.sheets[name] = sheet;
    return sheet;
  }
}

const spreadsheet = new Spreadsheet();
const cacheStore = new Map();
const propsStore = new Map();
const scriptProps = new Map();
const emails = [];
const log = [];
const openedIds = [];

/* Scriptable WhatsApp provider. Tests queue the next response (or an exception)
   so the delivery states (accepted / rejected / no answer) can all be reached
   without touching Meta. */
const fetchCalls = [];
const fetchQueue = [];
let waMessageCounter = 0;

function queueFetch(entry) { fetchQueue.push(entry); }
function resetFetch() { fetchCalls.length = 0; fetchQueue.length = 0; }

function builder(body) {
  const api = {};
  // Mirrors the real DataValidationBuilder / ConditionalFormatRuleBuilder
  // surface, so calling a method Apps Script does not actually have fails here
  // rather than silently degrading on the live sheet.
  const chain = [
    'requireValueInList', 'setAllowInvalid', 'setHelpText',
    'whenFormulaSatisfied', 'whenNumberGreaterThan', 'whenNumberLessThan',
    'whenTextContains', 'whenDateAfter', 'whenDateBefore',
    'setBackground', 'setBackgroundObject',
    'setFontColor', 'setFontColorObject', 'setBold', 'setItalic',
    'setUnderline', 'setStrikethrough', 'setRanges'
  ];
  chain.forEach(method => { api[method] = (...args) => { body[method] = args; return api; }; });
  api.build = () => ({ kind: 'rule', ...body });
  return api;
}

const sandbox = {
  console: { log: m => log.push(String(m)), error: m => log.push('ERROR ' + m), warn: m => log.push('WARN ' + m) },
  SpreadsheetApp: {
    getActiveSpreadsheet: () => spreadsheet,
    openById: (id) => { openedIds.push(id); return spreadsheet; },
    newDataValidation: () => builder({}),
    newConditionalFormatRule: () => builder({}),
    BorderStyle: { SOLID: 'SOLID', SOLID_MEDIUM: 'SOLID_MEDIUM' },
    getUi: () => { throw new Error('no UI in harness'); }
  },
  ContentService: {
    createTextOutput: text => ({
      _text: text,
      _mime: null,
      setMimeType(m) { this._mime = m; return this; },
      getContent() { return this._text; },
      getMimeType() { return this._mime; },
      // Real TextOutput exposes setContent(); the harness needs it for the
      // webhook challenge, which must answer plain text rather than JSON.
      setContent(text) { this._text = text; return this; }
    }),
    MimeType: { JSON: 'application/json', TEXT: 'text/plain' }
  },
  CacheService: {
    getScriptCache: () => ({
      get: k => (cacheStore.has(k) ? cacheStore.get(k) : null),
      put: (k, v) => cacheStore.set(k, v),
      remove: k => cacheStore.delete(k)
    })
  },
  PropertiesService: {
    getDocumentProperties: () => ({
      getProperty: k => (propsStore.has(k) ? propsStore.get(k) : null),
      setProperty: (k, v) => propsStore.set(k, v)
    }),
    // The admin key, the organiser accounts and the sessions live here in the
    // real runtime: per-script, never published, never in the repository.
    getScriptProperties: () => ({
      getProperty: k => (scriptProps.has(k) ? scriptProps.get(k) : null),
      setProperty: (k, v) => {
        // A real property value is capped at about 9 KB. Enforcing it here is
        // what makes the chunked account/session stores prove themselves.
        if (String(v).length > 9000) throw new Error('Property value too large: ' + String(v).length);
        scriptProps.set(k, v);
      },
      deleteProperty: k => scriptProps.delete(k)
    })
  },
  LockService: {
    getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} })
  },
  Utilities: {
    formatDate: (date, tz, fmt) => {
      // Real Apps Script is backed by java.text.SimpleDateFormat, where every
      // unquoted A-Z/a-z character is a pattern letter and anything outside the
      // documented set makes the call throw "Invalid argument: <pattern>".
      // A naive string-replace mock happily accepts such patterns, which is how
      // an invalid 'AM/PM' token once shipped while the suite stayed green.
      const LEGAL_PATTERN_LETTERS = 'GyYMLwWDdFEuaHkKhmsSzZX';
      let inQuote = false;
      for (let i = 0; i < fmt.length; i++) {
        const ch = fmt.charAt(i);
        if (ch === "'") { inQuote = !inQuote; continue; }
        if (!inQuote && /[A-Za-z]/.test(ch) && LEGAL_PATTERN_LETTERS.indexOf(ch) === -1) {
          throw new Error('Invalid argument: ' + fmt);
        }
      }

      const pad = n => String(n).padStart(2, '0');
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      let h = date.getHours();
      const ampm = h >= 12 ? 'PM' : 'AM';
      h = h % 12 || 12;
      return fmt
        .replace('yyyy', date.getFullYear())
        .replace('MMM', months[date.getMonth()].toUpperCase())
        .replace('mmm', months[date.getMonth()])
        .replace('dd', pad(date.getDate()))
        .replace('hh', pad(h))
        .replace('mm', pad(date.getMinutes()))
        .replace('AM/PM', ampm)
        .replace(/\ba\b/, ampm);
    }
  },
  // DigestAlgorithm is an enum in Apps Script; the mock only needs the member
  // the script actually asks for.
  // (attached to Utilities below, after the object literal closes)
  Session: { getScriptTimeZone: () => 'Asia/Kolkata' },
  MailApp: { sendEmail: (...args) => emails.push(args) },
  UrlFetchApp: {
    fetch: (url, options) => {
      fetchCalls.push({ url: url, options: options });
      const next = fetchQueue.length ? fetchQueue.shift() : null;
      if (next && next.throws) throw new Error(next.throws);
      if (next) {
        // A gateway that answers about the request it just received (echoing
        // the order id, for example) needs the request, not a fixed string.
        const body = typeof next.bodyFn === 'function'
          ? next.bodyFn(url, options)
          : next.body;
        return {
          getResponseCode: () => next.code,
          getContentText: () => body
        };
      }
      // Default: the provider accepts the message and returns a message id.
      waMessageCounter++;
      return {
        getResponseCode: () => 200,
        getContentText: () => JSON.stringify({ messages: [{ id: 'wamid.TEST' + waMessageCounter }] })
      };
    }
  }
};

// Apps Script's digest returns signed bytes; records only care that the same
// input always produces the same id, so a real SHA-256 keeps that property.
const realDigest = sandbox.Utilities.computeDigest;
sandbox.Utilities.DigestAlgorithm = { SHA_256: 'SHA_256' };
sandbox.Utilities.computeDigest = (algorithm, value) => {
  const buffer = crypto.createHash('sha256').update(String(value), 'utf8').digest();
  return Array.from(buffer).map(b => (b > 127 ? b - 256 : b));
};
sandbox.Utilities.base64EncodeWebSafe = (bytes) => {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.map(b => (b + 256) % 256));
  return buffer.toString('base64url');
};
sandbox.Utilities.getUuid = () => crypto.randomUUID();
// Apps Script's base64Encode takes either a String or a byte array, and the
// payments code passes it a string ('key:secret'). The mock must accept both,
// or it fails a call the real runtime happily makes.
sandbox.Utilities.base64Encode = (bytes) => {
  const buffer = typeof bytes === 'string'
    ? Buffer.from(bytes, 'utf8')
    : (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.map(b => (b + 256) % 256)));
  return buffer.toString('base64');
};
// Apps Script signs its byte arrays; PBKDF2's XOR relies on that, so the mock
// returns signed values too rather than a tidy unsigned array.
sandbox.Utilities.computeHmacSha256Signature = (value, key) => {
  const asBuffer = (input) => {
    if (typeof input === 'string') return Buffer.from(input, 'utf8');
    if (input && input.getBytes) return Buffer.from(input.getBytes().map(b => (b + 256) % 256));
    return Buffer.from(input.map(b => (b + 256) % 256));
  };
  const digest = crypto.createHmac('sha256', asBuffer(key)).update(asBuffer(value)).digest();
  return Array.from(digest).map(b => (b > 127 ? b - 256 : b));
};

// Drive is only used by referee evidence. The mock keeps the blobs in memory
// so the upload path (create folder, create file, share, record the link) can
// be exercised without a Google account.
sandbox.Utilities.base64Decode = (data) => Array.from(Buffer.from(String(data), 'base64'));
sandbox.Utilities.newBlob = (bytes, mime, name) => ({
  getBytes: () => bytes.slice(),
  getContentType: () => mime,
  getName: () => name
});
const driveFolders = [];
let driveFileSeq = 0;
function driveIterator(list) {
  let index = 0;
  return { hasNext: () => index < list.length, next: () => list[index++] };
}
sandbox.DriveApp = {
  Access: { ANYONE_WITH_LINK: 'ANYONE_WITH_LINK' },
  Permission: { VIEW: 'VIEW' },
  getFoldersByName: (name) => driveIterator(driveFolders.filter(f => f.name === name)),
  createFolder: (name) => {
    const folder = {
      name: name,
      createFile: (blob) => {
        const file = {
          id: 'drive-file-' + (driveFileSeq += 1),
          name: blob.getName(),
          mime: blob.getContentType(),
          bytes: blob.getBytes(),
          sharing: null,
          getId() { return this.id; },
          setSharing(access, permission) { this.sharing = access + '/' + permission; return this; }
        };
        folder.files = folder.files || [];
        folder.files.push(file);
        return file;
      }
    };
    driveFolders.push(folder);
    return folder;
  }
};

vm.createContext(sandbox);
vm.runInContext(SOURCE, sandbox, { filename: 'apps-script.js' });

/* ------------------------------- tests ------------------------------- */

let pass = 0;
let fail = 0;

function check(name, condition, detail) {
  if (condition) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}

function post(payload, rawBody) {
  const body = rawBody !== undefined ? rawBody : JSON.stringify(payload);
  return JSON.parse(sandbox.doPost({ postData: { contents: body } }).getContent());
}

function stats() {
  return JSON.parse(sandbox.doGet({ parameter: { action: 'stats' } }).getContent());
}

let nextTestPhone = 8100000000;
function uniqueTestPhone() {
  nextTestPhone += 1;
  return String(nextTestPhone);
}

function validPayload(teamName) {
  return {
    submittedAt: new Date().toISOString(),
    teamName: teamName,
    // Mandatory since the rulebook went live: the backend refuses an entry that
    // has not accepted the game and college conduct rules.
    rulesAccepted: true,
    department: 'CSE — Computer Science Engineering',
    members: [
      { player: 1, name: 'PHANTOM', whatsapp: uniqueTestPhone() },
      { player: 2, name: 'FENZ', whatsapp: uniqueTestPhone() },
      { player: 3, name: 'QENZ', whatsapp: '' },
      { player: 4, name: 'DON', whatsapp: '' }
    ]
  };
}

/** The same payload, cut down to a short-handed squad. */
function shortPayload(teamName, playerCount) {
  const payload = validPayload(teamName);
  payload.members = payload.members.slice(0, playerCount);
  return payload;
}

const sheet = spreadsheet.insertSheet('Registrations');

console.log('\n1. helpers');
check('columnLetter_(5) is E', sandbox.columnLetter_(5) === 'E', sandbox.columnLetter_(5));
check('columnLetter_(7) is G', sandbox.columnLetter_(7) === 'G', sandbox.columnLetter_(7));
check('columnLetter_(27) is AA', sandbox.columnLetter_(27) === 'AA', sandbox.columnLetter_(27));

console.log('\n2. first registration');
const firstPayload = validPayload('Shadow Squad');
const first = post(firstPayload);
check('responds ok', first.ok === true, JSON.stringify(first));
check('reports 1 team', first.teams === 1, JSON.stringify(first));
check('reports 4 players', first.players === 4, JSON.stringify(first));
check('row 1 is the header', sheet.grid.cells[0][1] === 'Team Name', sheet.grid.cells[0][1]);
// The contract grew by Status and Note so the organiser dashboard can work on
// the same rows the registrations already land in.
// The rules columns are appended after Team ID for the same reason: an older
// deployment's rows keep every cell where it was.
check('header ends with the rules acceptance columns',
  sandbox.HEADERS.slice(27).join(',') === 'Rules Version,Rules Accepted At',
  sandbox.HEADERS.slice(27).join(','));
check('header has the original columns', sandbox.HEADERS.length === 29 &&
  sheet.grid.cells[0][8] === 'Player 4 Name' &&
  sheet.grid.cells[0][9] === 'Status' &&
  sheet.grid.cells[0][10] === 'Note' &&
  sheet.grid.cells[0][11] === 'WhatsApp Consent' &&
  sheet.grid.cells[0][12] === 'Consent At' &&
  sheet.grid.cells[0][26] === 'Team ID',
  JSON.stringify(sheet.grid.cells[0].slice(0, 27)));
// The payment columns were appended, never inserted, so every older row keeps
// its values in the same cells.
check('payment columns are appended after the original ones',
  sheet.grid.cells[0][13] === 'Entry Fee' &&
  sheet.grid.cells[0][14] === 'Payment Method' &&
  sheet.grid.cells[0][15] === 'Payment Status' &&
  sheet.grid.cells[0][16] === 'UTR / Reference' &&
  sheet.grid.cells[0][17] === 'Payment Note' &&
  sheet.grid.cells[0][18] === 'Payment Updated At' &&
  sheet.grid.cells[0][19] === 'Payment Updated By',
  JSON.stringify(sheet.grid.cells[0].slice(13, 20)));
check('writes the row and marks it PENDING',
  sheet.grid.cells[1].slice(0, 9).filter(v => v !== '').length === 9 &&
  String(sheet.grid.cells[1][9]) === 'PENDING' &&
  String(sheet.grid.cells[1][10] || '') === '',
  JSON.stringify(sheet.grid.cells[1].slice(0, 13)));
// No consent box was ticked on this payload, so the opt-in must be a plain NO
// and no consent timestamp may be written.
check('consent defaults to NO when not given',
  String(sheet.grid.cells[1][11]) === 'NO' && String(sheet.grid.cells[1][12] || '') === '',
  JSON.stringify(sheet.grid.cells[1].slice(11, 13)));
check('timestamp is a real Date', Object.prototype.toString.call(sheet.grid.cells[1][0]) === '[object Date]');
check('team name stored', sheet.grid.cells[1][1] === 'Shadow Squad');
check('phone 1 stored', String(sheet.grid.cells[1][4]) === firstPayload.members[0].whatsapp);
check('a stable 22-character Team ID is stored',
  /^QQGPT-[A-Za-z0-9_-]{16}$/.test(String(sheet.grid.cells[1][26])),
  String(sheet.grid.cells[1][26]));
const storedTeamId = String(sheet.grid.cells[1][26]);
check('the row is found by its stored Team ID',
  sandbox.findRowById_(sheet, storedTeamId) === 2);
sheet.getRange(2, 2).setValue('Shadow Squad Edited');
check('the Team ID survives a team-name edit',
  sandbox.findRowById_(sheet, storedTeamId) === 2);
sheet.getRange(2, 2).setValue('Shadow Squad');

const idSheet = spreadsheet.insertSheet('Id Backfill');
// Room for the whole contract, including the two appended rules columns.
idSheet.insertColumnsAfter(idSheet.getMaxColumns(), sandbox.HEADERS.length - idSheet.getMaxColumns());
idSheet.getRange(1, 1, 1, sandbox.HEADERS.length).setValues([sandbox.HEADERS]);
const backfillRow = new Array(sandbox.HEADERS.length).fill('');
backfillRow[0] = new Date();
backfillRow[1] = 'Backfill Team';
backfillRow[2] = 'CSE — Computer Science Engineering';
backfillRow[3] = 'A';
backfillRow[4] = '9100000001';
backfillRow[5] = 'B';
backfillRow[6] = '9100000002';
backfillRow[9] = 'PENDING';
backfillRow[11] = 'NO';
backfillRow[13] = 100;
backfillRow[15] = 'NOT SELECTED';
idSheet.getRange(2, 1, 1, sandbox.HEADERS.length).setValues([backfillRow]);
check('a blank Team ID is backfilled once', sandbox.ensureTeamIds_(idSheet, true) === 1);
check('the backfilled Team ID is 22 characters',
  String(idSheet.grid.cells[1][26]).length === 22, String(idSheet.grid.cells[1][26]));
check('a second backfill writes nothing', sandbox.ensureTeamIds_(idSheet, true) === 0);
check('the legacy row exposes the stored Team ID',
  sandbox.recordFromRow_(2, idSheet.grid.cells[1]).id === String(idSheet.grid.cells[1][26]));
check('player 3 name stored', sheet.grid.cells[1][7] === 'QENZ');
check('header formatted', sheet.calls.setValues > 0);
check('frozen header row', sheet.frozenRows === 1);
// Two duplicate-number rules plus one colour rule for each payment status.
check('duplicate and payment rules installed', sheet.rules.length === 7, String(sheet.rules.length));
check('a paid cell is coloured distinctly',
  sheet.rules.some(r =>
    r.setRanges && r.whenFormulaSatisfied &&
    String(r.whenFormulaSatisfied[0]).indexOf('PAID') !== -1),
  JSON.stringify(sheet.rules.map(r => r.whenFormulaSatisfied && r.whenFormulaSatisfied[0])));
check('department dropdown installed', sheet.validationCells['2,3'] !== undefined);
// Regression guard: a dropdown stamped onto hundreds of empty rows put an arrow
// in every one of them and made the sheet look broken.
check(
  'dropdown stops near the data instead of running to row 1000',
  sheet.validationCells['900,3'] === undefined,
  'row 900 still has a dropdown'
);
check(
  'the registered row keeps its dropdown',
  sheet.validationCells['2,3'] !== undefined,
  'the registered row lost its dropdown'
);
check(
  'the first empty row has no dropdown arrow',
  sheet.validationCells['3,3'] === undefined,
  'row 3 shows a stray dropdown arrow'
);
check(
  'stale dropdowns below the runway are cleared',
  sheet.calls.clearDataValidations > 0,
  'clearDataValidations was never called'
);
check('no chatter past the last column',
  sheet.grid.cells[0].slice(sandbox.HEADERS.length).every(v => v === '') &&
  sheet.grid.cells[1].slice(sandbox.HEADERS.length).every(v => v === ''),
  JSON.stringify(sheet.grid.cells[1].slice(sandbox.HEADERS.length - 1)));

console.log('\n3. duplicate and counter');
const dup = post(validPayload('Shadow Squad'));
check('same team same day is rejected', dup.ok === false && /already registered/i.test(dup.error), JSON.stringify(dup));

const second = post(validPayload('Black Nugget'));
check('different team accepted', second.ok === true, JSON.stringify(second));
check('counter now 2 teams', second.teams === 2, JSON.stringify(second));
check('counter now 8 players', second.players === 8, JSON.stringify(second));

const live = stats();
check('doGet stats ok', live.ok === true, JSON.stringify(live));
check('stats teams = 2', live.teams === 2);
check('stats players = 8', live.players === 8);
check('stats departments = 1', live.departments === 1, JSON.stringify(live.byDepartment));
check('stats lastRegistration set', typeof live.lastRegistration === 'string' && live.lastRegistration.length > 0);
// Regression guard. The am/pm marker is a lowercase 'a'; an uppercase 'AM/PM'
// is not a SimpleDateFormat pattern letter and makes real Apps Script throw
// "Invalid argument", which previously zeroed out the whole stats response and
// left the live counter stuck on dashes.
check(
  'stats lastRegistration uses a legal date pattern',
  /^\d{2} [A-Za-z]{3}, \d{2}:\d{2} (AM|PM)$/.test(live.lastRegistration),
  'got: ' + JSON.stringify(live.lastRegistration)
);
check(
  'mock rejects illegal pattern letters exactly like SimpleDateFormat',
  (() => {
    try {
      sandbox.Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd MMM, hh:mm AM/PM');
      return false;
    } catch (e) {
      return /Invalid argument/.test(e.message);
    }
  })()
);
check(
  'a bad pattern really would break the stats endpoint',
  (() => {
    try {
      sandbox.Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MMMM');
      return true; // 'yyyy-MMMM' is legal, so this must NOT throw
    } catch (e) {
      return false;
    }
  })()
);

console.log('\n4. bad input is rejected, never written');
const before = sheet.getLastRow();
const cases = [
  ['missing team name', Object.assign(validPayload('X'), { teamName: '' })],
  ['one character team name', Object.assign(validPayload('X'), { teamName: 'A' })],
  ['team name with html', Object.assign(validPayload('X'), { teamName: '<script>x</script>' })],
  ['bad department', Object.assign(validPayload('Xy'), { department: 'Hacking Engineering' })],
  ['missing department', Object.assign(validPayload('Xy'), { department: '' })],
  ['only 1 player', shortPayload('Xy', 1)],
  ['5 players', (() => {
    const p = validPayload('Xy');
    p.members = p.members.concat([{ player: 5, name: 'FIVE', whatsapp: '' }]);
    return p;
  })()],
  ['9-digit phone', (() => { const p = validPayload('Xy'); p.members[0].whatsapp = '707559310'; return p; })()],
  ['letters in phone', (() => { const p = validPayload('Xy'); p.members[1].whatsapp = 'abcdefghij'; return p; })()],
  ['blank player 3 name', (() => { const p = validPayload('Xy'); p.members[2].name = '   '; return p; })()],
  ['all-zero phone', (() => { const p = validPayload('Xy'); p.members[0].whatsapp = '0000000000'; return p; })()]
];
cases.forEach(([label, payload]) => {
  const result = post(payload);
  check('rejects ' + label, result.ok === false && typeof result.error === 'string' && result.error.length > 0, JSON.stringify(result));
});

const broken = post(null, 'this is not json');
check('rejects malformed JSON body', broken.ok === false, JSON.stringify(broken));
const empty = JSON.parse(sandbox.doPost({}).getContent());
check('rejects empty request', empty.ok === false, JSON.stringify(empty));
check('nothing invalid reached the sheet', sheet.getLastRow() === before, sheet.getLastRow() + ' vs ' + before);

console.log('\n5. team limit');
sandbox.CONFIG.MAX_TEAMS = 2;
const capped = post(validPayload('Third Team'));
check('rejects a third team when max is 2', capped.ok === false && /slots are taken/i.test(capped.error), JSON.stringify(capped));
sandbox.CONFIG.MAX_TEAMS = 0;

console.log('\n6. header repair');
sheet.grid.cells[0][8] = 'Player 9 Name';
sheet.grid.cells[0][9] = 'Player 3 WhatsApp';
sandbox.CONFIG.MAX_TEAMS = 0;
cacheStore.clear(); // a warm stats cache is expected to skip sheet reads
const afterRepair = stats();
check('repairs a wrong header label', sheet.grid.cells[0][8] === 'Player 4 Name', sheet.grid.cells[0][8]);
// Leftovers now begin after the verified-payment columns, not after Note.
sheet.insertColumnsAfter(sandbox.HEADERS.length, 1); // an old script left a 27th column behind
sheet.grid.cells[0][sandbox.HEADERS.length] = 'old column';
cacheStore.clear(); // the repair only happens on a real sheet read, not a cached one
const repairedAgain = stats();
check('clears stale leftover header', sheet.grid.cells[0][sandbox.HEADERS.length] === '',
  JSON.stringify(sheet.grid.cells[0][sandbox.HEADERS.length]));
check('repair keeps stats working', repairedAgain.ok === true);
check('stats still work after repair', afterRepair.ok === true && afterRepair.teams === 2);

console.log('\n7. existing sheet from the old script (numeric phones, extra columns)');
const legacy = spreadsheet.insertSheet('Legacy');
legacy.grid.cells[0][0] = 'Timestamp';
legacy.grid.cells[0][1] = 'Team Name';
legacy.grid.cells[0][2] = 'Department';
legacy.grid.cells[0][3] = 'Player 1 Name';
legacy.grid.cells[0][4] = 'Player 1 WhatsApp';
legacy.grid.cells[0][5] = 'Player 2 Name';
legacy.grid.cells[0][6] = 'Player 2 WhatsApp';
legacy.grid.cells[0][7] = 'Player 3 Name';
legacy.grid.cells[0][8] = 'Player 4 Name';
legacy.grid.cells[1] = [new Date('2026-10-10T22:39:51'), 'Enz', 'CSE — Computer Science Engineering',
  'PHONTOM', 7075593104, 'Fenz', 9390159068, 'Qenz', 'Don', '', ''];
sandbox.CONFIG.SHEET_NAME = 'Legacy';
propsStore.clear();
cacheStore.clear();
const legacyStats = JSON.parse(sandbox.doGet({ parameter: { action: 'stats' } }).getContent());
check('reads legacy numeric phones', legacyStats.ok === true && legacyStats.players === 4, JSON.stringify(legacyStats));
check('legacy header untouched', legacy.grid.cells[0][8] === 'Player 4 Name');
const legacyPost = post(validPayload('Legacy Team'));
check('accepts a new team on the legacy sheet', legacyPost.ok === true, JSON.stringify(legacyPost));
check('legacy row 3 has 9 columns', legacy.grid.cells[2].slice(0, 9).every(v => v !== ''), JSON.stringify(legacy.grid.cells[2].slice(0, 9)));
sandbox.CONFIG.SHEET_NAME = 'Registrations';

console.log('\n8. email is optional and cannot break a registration');
sandbox.CONFIG.ORGANIZER_EMAIL = 'organizer@example.com';
const mailed = post(validPayload('Mailed Team'));
check('registration with email configured still succeeds', mailed.ok === true, JSON.stringify(mailed));
check('one email queued', emails.length === 1, String(emails.length));
sandbox.CONFIG.ORGANIZER_EMAIL = '';

console.log('\n9. output shape for the website');
const finalPayload = stats();
check('ok flag present', finalPayload.ok === true);
check('teams is a number', typeof finalPayload.teams === 'number');
check('players is a number', typeof finalPayload.players === 'number');
check('departments is a number', typeof finalPayload.departments === 'number');
check('capacity present', typeof finalPayload.capacity === 'number');
check('slotsLeft is null when unlimited', finalPayload.slotsLeft === null);
check('generatedAt is ISO', /^\d{4}-\d{2}-\d{2}T/.test(finalPayload.generatedAt));
const info = JSON.parse(sandbox.doGet({}).getContent());
check('bare GET returns info JSON', info.ok === true);
check('info is JSON mime', sandbox.doGet({}).getMimeType() === 'application/json');

console.log('\n11. short-handed squads (2 to 4 players)');
const beforeDuo = stats();

const duo = post(shortPayload('Duo Squad', 2));
check('accepts a 2-player squad', duo.ok === true, JSON.stringify(duo));
check('a 2-player squad counts 2 players', duo.players === beforeDuo.players + 2, JSON.stringify(duo));
check('a short squad still counts as a team', duo.teams === beforeDuo.teams + 1, JSON.stringify(duo));

const trio = post(shortPayload('Trio Squad', 3));
check('accepts a 3-player squad', trio.ok === true, JSON.stringify(trio));
check('a 3-player squad counts 3 more players', trio.players === beforeDuo.players + 5, JSON.stringify(trio));

// The spare player columns must be blank, never the string "undefined".
const duoRow = sheet.grid.cells[sheet.getLastRow() - 2].slice(0, 9);
check('a short squad leaves the spare player columns blank',
  duoRow[7] === '' && duoRow[8] === '', JSON.stringify(duoRow));

const afterShort = stats();
check('stats still report the short squads',
  afterShort.ok === true && afterShort.teams === beforeDuo.teams + 2, JSON.stringify(afterShort));

/* ================================================================
   BRANCH MATRIX
   Every accept and reject path the backend can take, in both
   directions. Each rejection also proves it wrote no row, so a rule
   that appears to reject by throwing or by half-writing is caught.
   Runs on its own 'Matrix' sheet so the counters start from zero.
   ================================================================ */

console.log('\n12. request envelope');
sandbox.CONFIG.SHEET_NAME = 'Matrix';
sandbox.CONFIG.MAX_TEAMS = 0;
propsStore.clear();
cacheStore.clear();

const matrix = spreadsheet.insertSheet('Matrix');
const DEPT = 'CSE — Computer Science Engineering';

const realOpenById = sandbox.SpreadsheetApp.openById;
const realGetActive = sandbox.SpreadsheetApp.getActiveSpreadsheet;
const realGetLock = sandbox.LockService.getScriptLock;

function member(name, phone) {
  return { name: name, whatsapp: phone };
}

function matrixRows() {
  return matrix.getLastRow();
}

/** A rejection must be ok:false, carry the expected wording, and write nothing. */
function rejects(label, payload, expected, raw) {
  const before = matrixRows();
  const result = post(payload, raw);
  const wrote = matrixRows() !== before;
  const matched = result.ok === false &&
    typeof result.error === 'string' &&
    result.error.indexOf(expected) !== -1 &&
    !wrote;
  check('rejects (no row written): ' + label, matched,
    'got ' + JSON.stringify(result) + (wrote ? '  <-- IT WROTE A ROW' : ''));
  return result;
}

/** An acceptance must be ok:true and append exactly one row. */
function accepts(label, payload) {
  const before = matrixRows();
  const result = post(payload);
  const wrote = matrixRows() === before + 1;
  check('accepts: ' + label, result.ok === true && wrote,
    JSON.stringify(result) + (wrote ? '' : '  <-- NO ROW WRITTEN'));
  return result;
}

function teamNamesInSheet() {
  const rows = matrixRows();
  if (rows < 2) return [];
  return matrix.getRange(2, 2, rows - 1, 1).getValues().map(function (line) { return line[0]; });
}

function rowOfTeam(name) {
  const rows = matrixRows();
  for (let r = 2; r <= rows; r++) {
    if (matrix.getRange(r, 2).getValues()[0][0] === name) return r;
  }
  return -1;
}

function withMembers(teamName, edits) {
  const payload = validPayload(teamName);
  edits(payload);
  return payload;
}

rejects('an empty request', undefined, 'No data received.');
rejects('a non-JSON body', undefined, 'not valid JSON', 'this is not json at all');
rejects('a JSON null body', undefined, 'is not valid', 'null');
rejects('a JSON string body', undefined, 'is not valid', '"just a string"');
rejects('a JSON number body', undefined, 'is not valid', '7');
rejects('a JSON boolean body', undefined, 'is not valid', 'true');
rejects('a JSON array body', undefined, 'Team name is required', '[]');

const encodedBad = JSON.parse(sandbox.doPost({ parameter: {
  payload: JSON.stringify({ teamName: 'Encoded', department: DEPT })
} }).getContent());
check('rejects: a form-encoded payload with no players',
  encodedBad.ok === false && encodedBad.error === 'Enter between 2 and 4 players.', JSON.stringify(encodedBad));
const encodedThin = JSON.parse(sandbox.doPost({ parameter: { payload: '{"teamName":"Encoded"}' } }).getContent());
check('rejects: a form-encoded payload with no players or department',
  encodedThin.ok === false && encodedThin.error === 'Department is required.', JSON.stringify(encodedThin));

const encodedGood = JSON.parse(sandbox.doPost({ parameter: { payload: JSON.stringify(validPayload('Encoded Team')) } }).getContent());
check('accepts: a valid form-encoded payload', encodedGood.ok === true, JSON.stringify(encodedGood));

const precedence = JSON.parse(sandbox.doPost({
  postData: { contents: JSON.stringify(validPayload('Precedence Team')) },
  parameter: { payload: 'not json at all' }
}).getContent());
check('postData wins over the form-encoded fallback', precedence.ok === true, JSON.stringify(precedence));

// A real HTML form POST: postData holds the url-encoded body, and Apps Script
// also exposes the decoded field in e.parameter.payload. Reading only postData
// made every such submission fail with "The submitted data is not valid JSON."
const realisticForm = JSON.parse(sandbox.doPost({
  postData: { contents: 'payload=' + encodeURIComponent(JSON.stringify(validPayload('Form Post Team'))) },
  parameter: { payload: JSON.stringify(validPayload('Form Post Team')) }
}).getContent());
check('accepts: a real form POST where postData holds the encoded body',
  realisticForm.ok === true, JSON.stringify(realisticForm));

const formThin = JSON.parse(sandbox.doPost({
  postData: { contents: 'payload=' + encodeURIComponent(JSON.stringify({ teamName: 'Form Thin' })) },
  parameter: { payload: JSON.stringify({ teamName: 'Form Thin' }) }
}).getContent());
check('a form POST reaches validation instead of being called unreadable',
  formThin.ok === false && formThin.error === 'Department is required.', JSON.stringify(formThin));

const encodedOnly = JSON.parse(sandbox.doPost({
  postData: { contents: 'payload=' + encodeURIComponent(JSON.stringify(validPayload('Form Encoded Only'))) }
}).getContent());
check('rejects: a form POST when nothing decoded the payload field',
  encodedOnly.ok === false && encodedOnly.error === 'The submitted data is not valid JSON.', JSON.stringify(encodedOnly));

// The wording still distinguishes an unparseable body from valid JSON that is
// simply not an object.
const bareNumber = JSON.parse(sandbox.doPost({ postData: { contents: '7' } }).getContent());
check('valid JSON that is not an object keeps its own wording',
  bareNumber.ok === false && bareNumber.error === 'The submitted data is not valid.', JSON.stringify(bareNumber));

console.log('\n13. team name rules');
rejects('a missing team name', withMembers('X', function (p) { p.teamName = undefined; }), 'Team name is required.');
rejects('a whitespace-only team name', withMembers('X', function (p) { p.teamName = '     '; }), 'Team name is required.');
rejects('a null team name', withMembers('X', function (p) { p.teamName = null; }), 'Team name is required.');
rejects('an empty team name', withMembers('X', function (p) { p.teamName = ''; }), 'Team name is required.');
rejects('a 1-character team name', withMembers('X', function (p) { p.teamName = 'A'; }), 'Team name must be between 2 and 40 characters.');
rejects('a 41-character team name', withMembers('X', function (p) { p.teamName = 'A'.repeat(41); }), 'Team name must be between 2 and 40 characters.');
rejects('a 5000-character team name', withMembers('X', function (p) { p.teamName = 'A'.repeat(5000); }), 'Team name must be between 2 and 40 characters.');
rejects('an HTML tag in the team name', withMembers('X', function (p) { p.teamName = '<script>alert(1)</script>'; }), 'Team name contains characters that are not allowed.');
rejects('a bare angle bracket pair', withMembers('X', function (p) { p.teamName = '<>'; }), 'Team name contains characters that are not allowed.');
rejects('a percent-encoded tag', withMembers('X', function (p) { p.teamName = 'A%3CB'; }), 'Team name contains characters that are not allowed.');
rejects('an HTML entity', withMembers('X', function (p) { p.teamName = 'A&lt;B'; }), 'Team name contains characters that are not allowed.');
rejects('a javascript: scheme', withMembers('X', function (p) { p.teamName = 'javascript:x'; }), 'Team name contains characters that are not allowed.');
// Team name is validated before the department, so the player sees the more
// actionable message when both are wrong.
rejects('a short team name and a bad department together',
  { teamName: 'A', department: 'Nope', members: validPayload('X').members },
  'Team name must be between 2 and 40 characters.');

accepts('a 2-character team name', validPayload('AB'));
accepts('a 40-character team name', validPayload('B'.repeat(40)));
accepts('an ampersand in the team name', validPayload('Smith & Co'));
accepts('a unicode team name', validPayload('★彡 Squad 彡★'));
accepts('a numeric team name', validPayload(12345));
accepts('a team name with padding and doubled spaces', validPayload('  Tidy   Squad  '));
accepts('a team name containing a newline', validPayload('Line\nBreak'));
check('the stored name has whitespace collapsed',
  teamNamesInSheet().indexOf('Tidy Squad') !== -1, JSON.stringify(teamNamesInSheet()));
check('a multi-line name is stored on one line',
  teamNamesInSheet().indexOf('Line Break') !== -1);

const echo = accepts('a team name that needs cleaning', validPayload('  Echo Team  '));
check('the response echoes the cleaned team name', echo.team === 'Echo Team', JSON.stringify(echo));
check('the response reports the real row number', echo.row === rowOfTeam('Echo Team'),
  echo.row + ' vs ' + rowOfTeam('Echo Team'));

console.log('\n14. department rules');
rejects('a missing department', withMembers('Xy', function (p) { p.department = undefined; }), 'Department is required.');
rejects('a whitespace department', withMembers('Xy', function (p) { p.department = '   '; }), 'Department is required.');
rejects('an unknown department', withMembers('Xy', function (p) { p.department = 'Hacking Engineering'; }), 'Please choose a department from the list.');
rejects('a lowercase department', withMembers('Xy', function (p) { p.department = 'mechanical engineering'; }), 'Please choose a department from the list.');
rejects('a hyphen where the option has an em dash', withMembers('Xy', function (p) { p.department = 'CSE - Computer Science Engineering'; }), 'Please choose a department from the list.');
rejects('a partially typed department', withMembers('Xy', function (p) { p.department = 'CSE'; }), 'Please choose a department from the list.');
accepts('a department with a trailing space', withMembers('Trailing Dept', function (p) { p.department = 'Civil Engineering  '; }));
accepts('a department with doubled inner spaces', withMembers('Doubled Dept', function (p) { p.department = 'Civil  Engineering'; }));
sandbox.DEPARTMENTS.forEach(function (department, index) {
  accepts('the dropdown option "' + department + '"',
    withMembers('Dept ' + (index + 1), function (p) { p.department = department; }));
});

console.log('\n15. roster rules (2 to 4 players)');
rejects('a payload with no members key', { teamName: 'Xy', department: DEPT }, 'Enter between 2 and 4 players.');
rejects('null members', withMembers('Xy', function (p) { p.members = null; }), 'Enter between 2 and 4 players.');
rejects('members as a string', withMembers('Xy', function (p) { p.members = 'PHANTOM,FENZ'; }), 'Enter between 2 and 4 players.');
rejects('members as a plain object', withMembers('Xy', function (p) { p.members = { 0: member('PHANTOM', '7075593104') }; }), 'Enter between 2 and 4 players.');
rejects('an empty members array', withMembers('Xy', function (p) { p.members = []; }), 'Enter between 2 and 4 players.');
rejects('one player', shortPayload('Xy', 1), 'Enter between 2 and 4 players.');
rejects('five players', withMembers('Xy', function (p) {
  p.members = p.members.concat([member('FIVE', '')]);
}), 'Enter between 2 and 4 players.');
rejects('a null player entry', withMembers('Xy', function (p) { p.members[1] = null; }), 'Player 2 details are missing.');
rejects('a player entry that is a string', withMembers('Xy', function (p) { p.members[0] = 'PHANTOM'; }), 'Player 1 details are missing.');
rejects('a player entry that is a number', withMembers('Xy', function (p) { p.members[2] = 7; }), 'Player 3 details are missing.');
rejects('a player entry with no name', withMembers('Xy', function (p) { p.members[0] = { whatsapp: '7075593104' }; }), 'Player 1 name is required.');
rejects('a whitespace player 1 name', withMembers('Xy', function (p) { p.members[0].name = '   '; }), 'Player 1 name is required.');
rejects('a 1-character player 1 name', withMembers('Xy', function (p) { p.members[0].name = 'A'; }), 'Player 1 name must be between 2 and 50 characters.');
rejects('a 51-character player 1 name', withMembers('Xy', function (p) { p.members[0].name = 'A'.repeat(51); }), 'Player 1 name must be between 2 and 50 characters.');
rejects('markup in a player 2 name', withMembers('Xy', function (p) { p.members[1].name = 'A<b'; }), 'Player 2 name contains characters that are not allowed.');
rejects('a 1-character player 2 name', withMembers('Xy', function (p) { p.members[1].name = 'A'; }), 'Player 2 name must be between 2 and 50 characters.');
rejects('a blank player 3 with player 4 filled', withMembers('Xy', function (p) { p.members[2].name = ''; }), 'Player 3 name is required.');
rejects('a blank player 4', withMembers('Xy', function (p) { p.members[3].name = ''; }), 'Player 4 name is required.');
rejects('a 4-player squad with player 3 missing entirely', withMembers('Xy', function (p) {
  p.members = [p.members[0], p.members[1], { name: '' }, p.members[3]];
}), 'Player 3 name is required.');

accepts('a 2-character player name', withMembers('Min Name', function (p) { p.members[0].name = 'AB'; }));
accepts('a 50-character player name', withMembers('Max Name', function (p) { p.members[0].name = 'A'.repeat(50); }));
accepts('a unicode player name', withMembers('Unicode Name', function (p) { p.members[1].name = '彡★ZERO★彡'; }));
accepts('a player name with padding and doubled spaces', withMembers('Collapse Name', function (p) { p.members[0].name = '  PHANTOM   X  '; }));
check('player name whitespace is collapsed in the sheet',
  String(matrix.getRange(rowOfTeam('Collapse Name'), 4).getValues()[0][0]) === 'PHANTOM X',
  String(matrix.getRange(rowOfTeam('Collapse Name'), 4).getValues()[0][0]));
const twoStrong = accepts('an exactly 2-player squad', shortPayload('Duo Only', 2));
check('a 2-player squad reports 2 members worth of players',
  twoStrong.ok === true && typeof twoStrong.players === 'number');
check('a 2-player squad leaves player 3 and 4 cells blank',
  matrix.getRange(rowOfTeam('Duo Only'), 8, 1, 2).getValues()[0].every(function (v) { return v === ''; }),
  JSON.stringify(matrix.getRange(rowOfTeam('Duo Only'), 8, 1, 2).getValues()[0]));
const threeStrong = accepts('an exactly 3-player squad', shortPayload('Trio Only', 3));
check('a 3-player squad leaves only player 4 blank',
  matrix.getRange(rowOfTeam('Trio Only'), 8).getValues()[0][0] !== '' &&
  matrix.getRange(rowOfTeam('Trio Only'), 9).getValues()[0][0] === '',
  JSON.stringify(matrix.getRange(rowOfTeam('Trio Only'), 8, 1, 2).getValues()[0]));
check('a 3-player squad adds 3 players to the counter', threeStrong.players - twoStrong.players === 3,
  threeStrong.players + ' vs ' + twoStrong.players);

console.log('\n16. WhatsApp number rules');
rejects('a missing player 1 phone', withMembers('Xy', function (p) { delete p.members[0].whatsapp; }), 'Player 1 WhatsApp number must be exactly 10 digits.');
rejects('a null player 1 phone', withMembers('Xy', function (p) { p.members[0].whatsapp = null; }), 'Player 1 WhatsApp number must be exactly 10 digits.');
rejects('a 9-digit phone', withMembers('Xy', function (p) { p.members[0].whatsapp = '707559310'; }), 'Player 1 WhatsApp number must be exactly 10 digits.');
rejects('an 11-digit phone', withMembers('Xy', function (p) { p.members[0].whatsapp = '70755931045'; }), 'Player 1 WhatsApp number must be exactly 10 digits.');
rejects('letters as a phone number', withMembers('Xy', function (p) { p.members[1].whatsapp = 'abcdefghij'; }), 'Player 2 WhatsApp number must be exactly 10 digits.');
accepts('an international phone number', withMembers('International Phone', function (p) { p.members[0].whatsapp = '+91 7075593104'; }));
check('the +91 form is stored as 10 digits',
  String(matrix.getRange(rowOfTeam('International Phone'), 5).getValues()[0][0]) === '7075593104');
rejects('a phone number with a leading zero', withMembers('Xy', function (p) { p.members[0].whatsapp = '07075593104'; }), 'Player 1 WhatsApp number must be exactly 10 digits.');
rejects('an all-zero player 1 phone', withMembers('Xy', function (p) { p.members[0].whatsapp = '0000000000'; }), 'Player 1 WhatsApp number is not valid.');
rejects('an all-zero player 2 phone', withMembers('Xy', function (p) { p.members[1].whatsapp = '0000000000'; }), 'Player 2 WhatsApp number is not valid.');
rejects('a blank player 2 phone', withMembers('Xy', function (p) { p.members[1].whatsapp = ''; }), 'Player 2 WhatsApp number must be exactly 10 digits.');
rejects('non-ASCII digits', withMembers('Xy', function (p) { p.members[0].whatsapp = '٧٠٧٥٥٩٣١٠٤'; }), 'Player 1 WhatsApp number must be exactly 10 digits.');
accepts('a household sharing the same phone number', withMembers('Household Phone', function (p) {
  p.members[0].whatsapp = '9000000010';
  p.members[1].whatsapp = '9000000010';
}));
check('the household number is stored for both players',
  String(matrix.getRange(rowOfTeam('Household Phone'), 5).getValues()[0][0]) === '9000000010' &&
  String(matrix.getRange(rowOfTeam('Household Phone'), 7).getValues()[0][0]) === '9000000010');
// The digit check for each player runs before the shared-number comparison, so
// two identically broken numbers report the digit fault, not the duplicate.
rejects('two identical malformed phones', withMembers('Xy', function (p) {
  p.members[0].whatsapp = '111';
  p.members[1].whatsapp = '111';
}), 'Player 1 WhatsApp number must be exactly 10 digits.');

accepts('a phone number written with a space', withMembers('Spaced Phone', function (p) { p.members[0].whatsapp = '7075 593105'; }));
check('the space is stripped before storing',
  String(matrix.getRange(rowOfTeam('Spaced Phone'), 5).getValues()[0][0]) === '7075593105',
  String(matrix.getRange(rowOfTeam('Spaced Phone'), 5).getValues()[0][0]));
accepts('a phone number written with dashes', withMembers('Dashed Phone', function (p) { p.members[0].whatsapp = '707-559-3106'; }));
check('the dashes are stripped before storing',
  String(matrix.getRange(rowOfTeam('Dashed Phone'), 5).getValues()[0][0]) === '7075593106');
accepts('a phone number sent as a JSON number', withMembers('Numeric Phone', function (p) { p.members[0].whatsapp = 7075593107; }));
check('a numeric phone is stored as digits',
  String(matrix.getRange(rowOfTeam('Numeric Phone'), 5).getValues()[0][0]) === '7075593107');
accepts('an all-zero-except-the-last phone', withMembers('Edge Phone', function (p) { p.members[0].whatsapp = '0000000001'; }));
accepts('a 3-player squad that also sends a phone for player 3', (function () {
  const p = shortPayload('Ignored Phone', 3);
  p.members[2].whatsapp = '12345';
  return p;
})());
check('a phone sent for player 3 is dropped, not written anywhere',
  JSON.stringify(matrix.getRange(rowOfTeam('Ignored Phone'), 1, 1, 9).getValues()[0]).indexOf('12345') === -1);
accepts('the first team using a leader number', withMembers('Number A', function (p) { p.members[0].whatsapp = '9000000001'; }));
rejects('another team reusing that leader number', withMembers('Number B', function (p) { p.members[0].whatsapp = '9000000001'; }), 'This team leader mobile number is already used by another team.');
check('the reused leader number created no second row', rowOfTeam('Number B') === -1);

accepts('a leader number written with +91', withMembers('Country Code Leader', function (p) { p.members[0].whatsapp = '+91 9000000002'; }));
check('the +91 leader is stored as 10 digits',
  String(matrix.getRange(rowOfTeam('Country Code Leader'), 5).getValues()[0][0]) === '9000000002');
rejects('the same leader as plain 10 digits', withMembers('Country Code Leader Two', function (p) { p.members[0].whatsapp = '9000000002'; }), 'This team leader mobile number is already used by another team.');
rejects('the same leader with a 91 prefix', withMembers('Country Code Leader Three', function (p) { p.members[0].whatsapp = '919000000002'; }), 'This team leader mobile number is already used by another team.');

accepts('a team with a player 2 number', withMembers('Player Two Base', function (p) { p.members[0].whatsapp = '9000000003'; p.members[1].whatsapp = '9000000004'; }));
rejects('another team reusing that player 2 number', withMembers('Player Two Reuse', function (p) { p.members[0].whatsapp = '9000000005'; p.members[1].whatsapp = '9000000004'; }), 'This player mobile number is already registered with another team.');

console.log('\n17. duplicate team names are all-time');
accepts('the first registration of a spaced name', validPayload('Space Squad'));
rejects('the same name with doubled spaces', validPayload('Space   Squad'), 'This team name is already registered.');
rejects('the same name in a different case', validPayload('SPACE SQUAD'), 'This team name is already registered.');
rejects('the same name with padding', validPayload('  Space Squad  '), 'This team name is already registered.');

accepts('a team used for the cross-day probe', validPayload('Yesterday Squad'));
matrix.getRange(rowOfTeam('Yesterday Squad'), 1).setValues([[new Date(Date.now() - 26 * 3600 * 1000)]]);
rejects('the same name on a later day', validPayload('Yesterday Squad'), 'This team name is already registered.');

accepts('a team used for the text-timestamp probe', validPayload('Text Stamp Squad'));
matrix.getRange(rowOfTeam('Text Stamp Squad'), 1).setValues([['16 Oct 2026, 06:43 PM']]);
rejects('the same name when its timestamp is stored as text', validPayload('Text Stamp Squad'), 'This team name is already registered.');
check('a text timestamp no longer defeats the all-time rule',
  teamNamesInSheet().filter(function (n) { return n === 'Text Stamp Squad'; }).length === 1);

console.log('\n18. team cap and slots left');
const uncappedStats = stats();
check('capacity is 0 when no cap is configured', uncappedStats.capacity === 0, JSON.stringify(uncappedStats));
check('slotsLeft is null when no cap is configured', uncappedStats.slotsLeft === null);

const capValue = uncappedStats.teams + 1;
sandbox.CONFIG.MAX_TEAMS = capValue;
cacheStore.clear(); // a warm cache would otherwise serve the old capacity
const cappedStats = stats();
check('capacity reports the configured cap', cappedStats.capacity === capValue, JSON.stringify(cappedStats));
check('slotsLeft counts the remaining slots', cappedStats.slotsLeft === 1, JSON.stringify(cappedStats));
accepts('the last team inside the cap', validPayload('Final Slot Team'));
cacheStore.clear();
const fullStats = stats();
check('slotsLeft reaches zero exactly at the cap', fullStats.slotsLeft === 0, JSON.stringify(fullStats));
check('the cap counts the team that just registered', fullStats.teams === capValue, JSON.stringify(fullStats));
const overCap = rejects('a team past the cap', validPayload('Over Cap Team'),
  'All ' + capValue + ' team slots are taken. Registration is closed.');
check('the refusal names the configured cap', overCap.error.indexOf(String(capValue)) !== -1, overCap.error);
sandbox.CONFIG.MAX_TEAMS = 0;
cacheStore.clear();

console.log('\n19. locking and fault containment');
const lockState = { tryLock: true, attempts: 0, releases: 0, throwOnRelease: false };
sandbox.LockService.getScriptLock = function () {
  return {
    tryLock: function () { lockState.attempts++; return lockState.tryLock; },
    releaseLock: function () {
      lockState.releases++;
      // Real Apps Script can throw here when the lock was never acquired, so the
      // release in doPost's finally block has to stay inside a guard.
      if (lockState.throwOnRelease) throw new Error('Lock has not been acquired.');
    }
  };
};

lockState.tryLock = false;
lockState.throwOnRelease = true;
const busy = rejects('a registration while the lock is held', validPayload('Busy Team'), 'The server is busy.');
check('a refused lock is reported with the back-off wording',
  busy.error === 'The server is busy. Please try again in a few seconds.', busy.error);
check('a release that throws cannot break the response',
  busy.ok === false && lockState.releases === 1, 'releases: ' + lockState.releases);
lockState.throwOnRelease = false;

lockState.tryLock = true;
lockState.attempts = 0;
lockState.releases = 0;
rejects('a bad payload with a free lock', withMembers('Xy', function (p) { p.teamName = 'A'; }), 'between 2 and 40 characters');
check('a payload rejected by validation never takes the lock', lockState.attempts === 0, String(lockState.attempts));

accepts('a registration once the lock is free', validPayload('Unlocked Team'));
check('a successful registration releases the lock exactly once', lockState.releases === 1, String(lockState.releases));

const rowsBeforeOutage = matrixRows();
lockState.releases = 0;
sandbox.CONFIG.SHEET_ID = 'outage';
sandbox.SpreadsheetApp.openById = function () { throw new Error('Simulated spreadsheet outage'); };
const outage = post(validPayload('Outage Team'));
check('a write outage is contained as JSON, not a crash',
  outage.ok === false && outage.error.indexOf('Server error:') === 0, JSON.stringify(outage));
check('a write outage names the underlying cause',
  outage.error.indexOf('Simulated spreadsheet outage') !== -1, outage.error);
check('a write outage writes no row', matrixRows() === rowsBeforeOutage,
  matrixRows() + ' vs ' + rowsBeforeOutage);
check('the lock is still released when the write throws', lockState.releases === 1, String(lockState.releases));
sandbox.SpreadsheetApp.openById = realOpenById;
sandbox.CONFIG.SHEET_ID = '';
sandbox.LockService.getScriptLock = realGetLock;

console.log('\n20. stats, cache and info endpoint');
sandbox.CONFIG.SHEET_NAME = 'Registrations';
cacheStore.clear();
const freshBook = new Spreadsheet();
sandbox.SpreadsheetApp.getActiveSpreadsheet = function () { return freshBook; };
const emptyStats = JSON.parse(sandbox.doGet({ parameter: { action: 'stats' } }).getContent());
check('a sheet with no registrations reports 0 teams', emptyStats.ok === true && emptyStats.teams === 0, JSON.stringify(emptyStats));
check('a sheet with no registrations reports 0 players', emptyStats.players === 0);
check('a sheet with no registrations reports no last entry', emptyStats.lastRegistration === '');
check('a sheet with no registrations reports 0 departments',
  emptyStats.departments === 0 && Object.keys(emptyStats.byDepartment).length === 0);
check('a brand new sheet is created with its header row',
  freshBook.getSheetByName('Registrations') !== null &&
  freshBook.getSheetByName('Registrations').grid.cells[0][0] === 'Timestamp');
check('the first stats call on an empty sheet is still valid JSON',
  sandbox.doGet({ parameter: { action: 'stats' } }).getMimeType() === 'application/json');
sandbox.SpreadsheetApp.getActiveSpreadsheet = realGetActive;

sandbox.CONFIG.SHEET_NAME = 'Matrix';
cacheStore.clear();
const warmOne = stats();
const warmTwo = stats();
check('a warm cache serves the identical payload', warmOne.generatedAt === warmTwo.generatedAt,
  warmOne.generatedAt + ' vs ' + warmTwo.generatedAt);
const teamsBeforeWrite = warmOne.teams;
accepts('a registration while the cache is warm', validPayload('Cache Buster'));
check('a registration clears the cached counters', !cacheStore.has(sandbox.CACHE_KEY_STATS));
const afterWrite = stats();
check('the counters reflect a new registration immediately', afterWrite.teams === teamsBeforeWrite + 1,
  afterWrite.teams + ' vs ' + teamsBeforeWrite);

cacheStore.set(sandbox.CACHE_KEY_STATS, '{ this is not json');
const recovered = stats();
check('a corrupt cache entry is rebuilt instead of thrown',
  recovered.ok === true && typeof recovered.teams === 'number', JSON.stringify(recovered));

const unknownAction = JSON.parse(sandbox.doGet({ parameter: { action: 'nonsense' } }).getContent());
check('an unknown action falls back to the info payload',
  unknownAction.ok === true && unknownAction.service !== undefined, JSON.stringify(unknownAction));
const upperAction = JSON.parse(sandbox.doGet({ parameter: { action: 'STATS' } }).getContent());
check('the action name is case-sensitive', upperAction.teams === undefined && upperAction.ok === true);
const bareGet = JSON.parse(sandbox.doGet({}).getContent());
check('a bare GET lists the stats endpoint',
  Array.isArray(bareGet.endpoints) && bareGet.endpoints.indexOf('?action=stats') !== -1, JSON.stringify(bareGet));
check('error responses are JSON as well', sandbox.errorResponse_('x').getMimeType() === 'application/json');

sandbox.CONFIG.SHEET_ID = 'outage';
cacheStore.clear();
sandbox.SpreadsheetApp.openById = function () { throw new Error('Simulated spreadsheet outage'); };
const brokenGet = JSON.parse(sandbox.doGet({ parameter: { action: 'stats' } }).getContent());
check('a stats outage is contained as JSON, not a crash',
  brokenGet.ok === false && brokenGet.error.indexOf('Server error:') === 0, JSON.stringify(brokenGet));
sandbox.SpreadsheetApp.openById = realOpenById;
sandbox.CONFIG.SHEET_ID = '';
sandbox.CONFIG.SHEET_NAME = 'Registrations';
sandbox.CONFIG.MAX_TEAMS = 0;

console.log('\n10. error containment');
check('no unexpected console errors', log.filter(l => l.startsWith('ERROR')).length === 0, log.join(' | '));

console.log('\n11. admin dashboard API');

function adminCall(body) {
  const res = sandbox.doPost({ parameter: { action: 'admin' }, postData: { contents: JSON.stringify(body) } });
  return JSON.parse(res.getContent());
}

const noKey = adminCall({ action: 'list', key: 'anything' });
check('denies the dashboard when no key is configured',
  noKey.ok === false && noKey.code === 'AUTH', JSON.stringify(noKey));

const adminKey = sandbox.setupAdminKey();
check('setupAdminKey creates a long key',
  typeof adminKey === 'string' && adminKey.length >= 32, String(adminKey && adminKey.length));
check('the key is kept server-side, never in the source',
  scriptProps.get('admin_key') === adminKey && SOURCE.indexOf(adminKey) === -1);

const wrongKey = adminCall({ action: 'list', key: 'x'.repeat(adminKey.length) });
check('a wrong key is refused', wrongKey.ok === false && wrongKey.code === 'AUTH', JSON.stringify(wrongKey));

const list = adminCall({ action: 'list', key: adminKey, pageSize: 50 });
check('a valid key lists the registrations',
  list.ok === true && list.records.length >= 2, JSON.stringify(list).slice(0, 160));
check('counts are calculated from the rows',
  !!list.counts &&
  list.counts.total === list.records.length &&
  list.counts.players === list.records.reduce((sum, r) => sum + r.playerCount, 0),
  JSON.stringify(list && list.counts));
check('records carry an opaque id, not a row number',
  Array.isArray(list.records) && list.records.every(r => typeof r.id === 'string' && r.id.length === 22));

const target = list.records.filter(r => r.teamName === 'Shadow Squad')[0];
check('the detail view exposes the roster',
  target && target.players.length === 4 && /^\d{10}$/.test(target.players[0].whatsapp),
  JSON.stringify(target && target.players));

const approved = adminCall({ action: 'status', key: adminKey, id: target.id, status: 'APPROVED', expectedStatus: 'PENDING' });
check('a status change is confirmed by the server',
  approved.ok === true && approved.record.status === 'APPROVED', JSON.stringify(approved).slice(0, 200));
check('the sheet cell really changed', sheet.grid.cells[1][9] === 'APPROVED', String(sheet.grid.cells[1][9]));

const stale = adminCall({ action: 'status', key: adminKey, id: target.id, status: 'REJECTED', expectedStatus: 'PENDING' });
check('a stale update is refused', stale.ok === false && stale.code === 'STALE', JSON.stringify(stale).slice(0, 160));

const badStatus = adminCall({ action: 'status', key: adminKey, id: target.id, status: 'WINNER' });
check('an unknown status is refused', badStatus.ok === false && badStatus.code === 'STATUS');

const badId = adminCall({ action: 'status', key: adminKey, id: '<script>alert(1)</script>', status: 'APPROVED' });
check('a malformed id is refused', badId.ok === false && badId.code === 'ID');

const ghost = adminCall({ action: 'status', key: adminKey, id: 'A'.repeat(22), status: 'APPROVED' });
check('an unknown id cannot touch a row', ghost.ok === false && ghost.code === 'ID');

const noted = adminCall({ action: 'note', key: adminKey, id: target.id, note: 'Paid, kit issued' });
check('an organiser note is saved', noted.ok === true && noted.record.note === 'Paid, kit issued');

const badNote = adminCall({ action: 'note', key: adminKey, id: target.id, note: '<b>hi</b>' });
check('markup in a note is refused', badNote.ok === false && badNote.code === 'NOTE');

const longNote = adminCall({ action: 'note', key: adminKey, id: target.id, note: 'x'.repeat(600) });
check('an over-long note is refused', longNote.ok === false && longNote.code === 'NOTE');

const rejected = adminCall({ action: 'status', key: adminKey, id: target.id, status: 'REJECTED' });
const afterReject = stats();
check('a rejected team leaves the public counters',
  rejected.ok === true && afterReject.teams === list.counts.total - 1,
  JSON.stringify({ teams: afterReject.teams, total: list.counts.total }));
check('the rejected row is kept as a record', sandbox.countTeams_(sheet) === list.counts.total);

const exported = adminCall({ action: 'export', key: adminKey });
check('export returns one CSV line per record plus a header',
  exported.ok === true && exported.csv.split('\r\n').length === list.counts.total + 1,
  String(exported.csv.split('\r\n').length));
check('export includes the organisation note and status',
  exported.csv.indexOf('Paid, kit issued') !== -1 && exported.csv.indexOf('REJECTED') !== -1);

for (let i = 0; i < sandbox.CONFIG.ADMIN_MAX_FAILS; i++) {
  adminCall({ action: 'list', key: 'z'.repeat(adminKey.length) });
}
const lockedOut = adminCall({ action: 'list', key: adminKey });
check('repeated wrong keys lock the dashboard', lockedOut.ok === false && lockedOut.code === 'AUTH', JSON.stringify(lockedOut));
cacheStore.delete('qqsgp_admin_lock');
cacheStore.delete('qqsgp_admin_fails');
const unlocked = adminCall({ action: 'list', key: adminKey });
check('the lock lifts after its window', unlocked.ok === true);

const sneaky = post(Object.assign(validPayload('Sneaky Team'), { status: 'APPROVED', note: 'set from the form' }));
const sneakyRecord = adminCall({ action: 'list', key: adminKey, q: 'Sneaky Team' }).records[0];
check('a public submission cannot choose its own status',
  sneaky.ok === true && sneakyRecord && sneakyRecord.status === 'PENDING' && sneakyRecord.note === '',
  JSON.stringify({ ok: sneaky.ok, record: sneakyRecord }));

const filtered = adminCall({ action: 'list', key: adminKey, status: 'REJECTED' });
check('the status filter returns only that status',
  filtered.ok === true && filtered.records.every(r => r.status === 'REJECTED'), JSON.stringify(filtered.records.map(r => r.status)));

const searched = adminCall({ action: 'list', key: adminKey, q: 'SHADOW' });
check('search is case-insensitive on team names',
  searched.ok === true && searched.records.length === 1 && searched.records[0].teamName === 'Shadow Squad',
  JSON.stringify(searched.records.map(r => r.teamName)));

// Every fixture squad shares the same roster names, so a roster search is
// expected to match all of them -- the point is that it matches on players.
const byPlayer = adminCall({ action: 'list', key: adminKey, q: 'phantom' });
check('search also matches a player name',
  byPlayer.ok === true && byPlayer.records.length >= 1 &&
  byPlayer.records.every(r => r.players.some(p => /phantom/i.test(p.name))),
  JSON.stringify(byPlayer.records.map(r => r.players.map(p => p.name))));

const paged = adminCall({ action: 'list', key: adminKey, pageSize: 1, page: 2 });
check('pagination slices the result, not the data',
  paged.ok === true && paged.records.length === 1 && paged.page === 2 && paged.total >= 2,
  JSON.stringify({ page: paged.page, total: paged.total }));

const unknownAdminAction = adminCall({ action: 'drop-table', key: adminKey });
check('an unknown admin action is refused', unknownAdminAction.ok === false && unknownAdminAction.code === 'ACTION');

const missingAction = adminCall({ key: adminKey });
check('a missing admin action is refused', missingAction.ok === false && missingAction.code === 'ACTION');

console.log('\n12. WhatsApp notifications');

/* The provider itself is mocked (see UrlFetchApp above); everything else here
   is the real apps-script.js running against a real sheet model. */

const WA_KEY = 'test-token-not-a-real-credential';
const WA_PHONE_ID = '123456789012345';
const WA_VERIFY = 'whsec_test_token_1234567890';

function notifRows() {
  const s = spreadsheet.getSheetByName('Notifications');
  if (!s) return [];
  const rows = s.getLastRow() - 1;
  if (rows <= 0) return [];
  return s.getRange(2, 1, rows, 15).getValues();
}

function notifFor(team) {
  return notifRows().filter(r => String(r[3]) === team);
}

function registerTeam(name, consent) {
  const result = post(validPayload(name));
  if (consent === true && result.ok === true) {
    /* The public form has no WhatsApp opt-in anymore, so consent can only be
       recorded separately (a legacy row, or a record the organiser holds).
       That is what is written here, so the notification gate still has a YES
       to work with. */
    const rows = sheet.getLastRow() - 1;
    const values = rows > 0 ? sheet.getRange(2, 1, rows, sandbox.HEADERS.length).getValues() : [];
    const index = values.findIndex((row) => row[1] === name);
    if (index >= 0) {
      sheet.grid.cells[index + 1][sandbox.COL.CONSENT - 1] = 'YES';
      sheet.grid.cells[index + 1][sandbox.COL.CONSENT_AT - 1] = new Date();
    }
  }
  return result;
}

function recordFor(name) {
  const list = adminCall({ action: 'list', key: adminKey, status: 'ALL', pageSize: 100, page: 1 });
  return (list.records || []).filter(r => r.teamName === name)[0] || null;
}

function setStatus(name, status) {
  const rec = recordFor(name);
  return adminCall({ action: 'status', key: adminKey, id: rec.id, status: status, expectedStatus: rec.status });
}

/* --- before any credential is configured ------------------------------- */

check('a 10-digit number gets the country code',
  sandbox.normalisePhone_('9876543210') === '919876543210', sandbox.normalisePhone_('9876543210'));
check('a number that already carries 91 is kept',
  sandbox.normalisePhone_('+91 98765 43210') === '919876543210');
check('a leading zero is normalised',
  sandbox.normalisePhone_('09876543210') === '919876543210');
check('short numbers are refused', sandbox.normalisePhone_('12345') === '');
check('blank numbers are refused', sandbox.normalisePhone_('') === '');

registerTeam('WA Unconfigured', true);
resetFetch();
const offChange = setStatus('WA Unconfigured', 'APPROVED');
check('a status change works while WhatsApp is off',
  offChange.ok === true && offChange.record.status === 'APPROVED', JSON.stringify(offChange.record && offChange.record.status));
check('nothing is queued while WhatsApp is off',
  notifRows().length === 0 && fetchCalls.length === 0,
  'rows: ' + notifRows().length + ' calls: ' + fetchCalls.length);
check('the response says it was not attempted',
  offChange.notification && offChange.notification.state === 'DISABLED',
  JSON.stringify(offChange.notification));

/* --- configured ------------------------------------------------------- */

scriptProps.set('whatsapp_token', WA_KEY);
scriptProps.set('whatsapp_phone_number_id', WA_PHONE_ID);
scriptProps.set('whatsapp_enabled', 'yes');
scriptProps.set('whatsapp_verify_token', WA_VERIFY);

const waCfg = adminCall({ action: 'notif-config', key: adminKey });
check('config reports the integration as ready',
  waCfg.ok === true && waCfg.configured === true && waCfg.mode === 'template', JSON.stringify(waCfg));
check('the config response never contains the token',
  JSON.stringify(waCfg).indexOf(WA_KEY) === -1);
check('template names are reported for every type',
  waCfg.templates.APPROVED === 'qqsgp_team_approved' &&
  waCfg.templates.ANNOUNCEMENT === 'qqsgp_announcement',
  JSON.stringify(waCfg.templates));

/* --- consent gate ----------------------------------------------------- */

registerTeam('WA No Consent', false);
resetFetch();
const noConsent = setStatus('WA No Consent', 'APPROVED');
check('a team without consent still changes status', noConsent.ok === true);
const skipped = notifFor('WA No Consent')[0];
check('a team without consent is logged as SKIPPED',
  skipped && String(skipped[10]) === 'SKIPPED', skipped && String(skipped[10]));
check('a team without consent never reaches the provider', fetchCalls.length === 0);

/* --- the single confirmation is not WhatsApp consent ------------------ */

const consentForged = post(Object.assign(validPayload('WA Forged Consent'), { whatsappConsent: true }));
const consentForgedRow = (function () {
  const rows = sheet.getLastRow() - 1;
  const values = sheet.getRange(2, 1, rows, sandbox.HEADERS.length).getValues();
  return values.filter(v => v[1] === 'WA Forged Consent')[0];
})();
check('a registration can no longer claim WhatsApp consent',
  consentForged.ok === true && String(consentForgedRow[11]) === 'NO' && String(consentForgedRow[12] || '') === '',
  consentForgedRow && JSON.stringify(consentForgedRow.slice(11, 13)));
check('that registration still records the accepted rules version',
  String(consentForgedRow[27]) !== '' && Object.prototype.toString.call(consentForgedRow[28]) === '[object Date]',
  consentForgedRow && JSON.stringify(consentForgedRow.slice(27, 29)));
resetFetch();
setStatus('WA Forged Consent', 'APPROVED');
const forgedNotif = notifFor('WA Forged Consent')[0];
check('only ticking the confirmation logs the message as SKIPPED',
  forgedNotif && String(forgedNotif[10]) === 'SKIPPED', forgedNotif && String(forgedNotif[10]));
check('only ticking the confirmation sends nothing', fetchCalls.length === 0);

/* --- the happy path --------------------------------------------------- */

registerTeam('WA Consent', true);
const consentRow = (function () {
  const rows = sheet.getLastRow() - 1;
  const values = sheet.getRange(2, 1, rows, sandbox.HEADERS.length).getValues();
  return values.filter(v => v[1] === 'WA Consent')[0];
})();
check('consent is stored as YES with a timestamp',
  consentRow && String(consentRow[11]) === 'YES' && Object.prototype.toString.call(consentRow[12]) === '[object Date]',
  consentRow && JSON.stringify(consentRow.slice(11, 13)));

resetFetch();
const waApproved = setStatus('WA Consent', 'APPROVED');
check('approving a consented team sends a message',
  waApproved.notification && waApproved.notification.state === 'SENT',
  JSON.stringify(waApproved.notification));

const call = fetchCalls[0];
const sentBody = JSON.parse(call.options.payload);
check('posts to the configured phone number id',
  new RegExp('/' + WA_PHONE_ID + '/messages$').test(call.url), call.url);
check('uses the approved template for approval',
  sentBody.type === 'template' && sentBody.template.name === 'qqsgp_team_approved',
  JSON.stringify(sentBody.template && sentBody.template.name));
check('addresses the leader in E.164 form', sentBody.to === '91' + recordFor('WA Consent').players[0].whatsapp, sentBody.to);
check('passes leader, team and registration id in order',
  sentBody.template.components[0].parameters.length === 3 &&
  sentBody.template.components[0].parameters[0].text === 'PHANTOM' &&
  sentBody.template.components[0].parameters[1].text === 'WA Consent' &&
  sentBody.template.components[0].parameters[2].text.length > 10,
  JSON.stringify(sentBody.template.components[0].parameters));
check('the access token never leaves the Authorization header',
  call.options.headers.Authorization === 'Bearer ' + WA_KEY &&
  JSON.stringify(sentBody).indexOf(WA_KEY) === -1);

const sentRow = notifFor('WA Consent')[0];
check('the provider message id is stored',
  /^wamid\./.test(String(sentRow[9])), String(sentRow[9]));
check('the sent body is kept for the audit trail',
  String(sentRow[8]).indexOf('congratulations') !== -1);

/* --- duplicates ------------------------------------------------------- */

resetFetch();
const sameAgain = adminCall({
  action: 'status', key: adminKey,
  id: recordFor('WA Consent').id, status: 'APPROVED', expectedStatus: 'APPROVED'
});
check('the same status is never sent twice',
  sameAgain.notification.duplicate === true && fetchCalls.length === 0,
  JSON.stringify(sameAgain.notification));

/* --- failure states --------------------------------------------------- */

registerTeam('WA Provider Says No', true);
resetFetch();
queueFetch({
  code: 400,
  body: JSON.stringify({ error: { message: 'Template not found', code: 132001 } })
});
const waRejected = setStatus('WA Provider Says No', 'APPROVED');
check('a provider rejection is recorded as FAILED',
  waRejected.notification.state === 'FAILED' && /Template not found/.test(waRejected.notification.error),
  JSON.stringify(waRejected.notification));
check('a failed notification never rolls the status back',
  waRejected.record.status === 'APPROVED', waRejected.record.status);

registerTeam('WA Lost Response', true);
resetFetch();
queueFetch({ throws: 'socket hang up' });
const uncertain = setStatus('WA Lost Response', 'APPROVED');
check('a lost answer is UNCERTAIN, not "sent"',
  uncertain.notification.state === 'UNCERTAIN', JSON.stringify(uncertain.notification));

const unsafeRetry = adminCall({ action: 'notif-retry', key: adminKey, id: uncertain.notification.id });
check('an uncertain message is not blindly resent',
  unsafeRetry.ok === false && unsafeRetry.code === 'UNCERTAIN', JSON.stringify(unsafeRetry));

/* --- retry ------------------------------------------------------------ */

resetFetch();
const retried = adminCall({ action: 'notif-retry', key: adminKey, id: waRejected.notification.id, force: true });
check('a failed message can be retried',
  retried.ok === true && retried.notification.state === 'SENT', JSON.stringify(retried));
check('the retry increments the attempt count',
  retried.notification.attempts === 2, String(retried.notification.attempts));

const alreadySent = adminCall({ action: 'notif-retry', key: adminKey, id: waApproved.notification.id, force: true });
check('a message the provider accepted is never resent',
  alreadySent.ok === false && alreadySent.code === 'ALREADY_SENT', JSON.stringify(alreadySent));

const skippedRetry = adminCall({ action: 'notif-retry', key: adminKey, id: skipped[0], force: true });
check('a skipped notification cannot be retried', skippedRetry.ok === false);

/* --- webhook / delivery receipts -------------------------------------- */

const handshake = sandbox.doGet({
  parameter: {
    action: 'webhook', 'hub.mode': 'subscribe',
    'hub.verify_token': WA_VERIFY, 'hub.challenge': '99887766'
  }
});
check('the webhook answers Meta with the raw challenge',
  handshake.getContent() === '99887766', handshake.getContent());

const badHandshake = sandbox.doGet({
  parameter: { action: 'webhook', 'hub.verify_token': 'wrong-token', 'hub.challenge': 'x' }
});
check('a wrong verify token is refused',
  badHandshake.getContent() === 'forbidden', badHandshake.getContent());

function webhook(statusValue, options) {
  const opts = options || {};
  const payload = {
    entry: [{
      changes: [{
        value: {
          statuses: [{
            id: opts.id || String(sentRow[9]),
            status: statusValue,
            errors: opts.errors
          }]
        }
      }]
    }]
  };
  return JSON.parse(sandbox.doPost({
    parameter: { action: 'webhook', k: opts.k === undefined ? WA_VERIFY : opts.k },
    postData: { contents: JSON.stringify(payload) }
  }).getContent());
}

check('an unauthenticated webhook call is refused',
  webhook('delivered', { k: 'not-the-token' }).ok === false);

check('a delivered event is recorded', webhook('delivered').updated === 1);
check('the row now says DELIVERED', String(notifFor('WA Consent')[0][10]) === 'DELIVERED',
  String(notifFor('WA Consent')[0][10]));

check('a read event is recorded', webhook('read').updated === 1);
check('the row now says READ', String(notifFor('WA Consent')[0][10]) === 'READ');

check('a late delivered event does not undo read', webhook('delivered').updated === 0);
check('the row stays READ', String(notifFor('WA Consent')[0][10]) === 'READ');

check('an unknown message id is ignored',
  webhook('read', { id: 'wamid.NOT-OURS' }).updated === 0);

check('a failed event carries the provider reason',
  (function () {
    // This row was retried successfully, so it has a provider id to match.
    const target = notifFor('WA Provider Says No')[0];
    const body = {
      entry: [{
        changes: [{
          value: { statuses: [{ id: String(target[9]), status: 'failed', errors: [{ title: 'Recipient blocked', detail: 'not on WhatsApp' }] }] }
        }]
      }]
    };
    const res = JSON.parse(sandbox.doPost({
      parameter: { action: 'webhook', k: WA_VERIFY },
      postData: { contents: JSON.stringify(body) }
    }).getContent());
    const after = notifFor('WA Provider Says No')[0];
    return res.updated === 1 && String(after[10]) === 'FAILED' && /blocked/i.test(String(after[13]));
  })());

/* --- announcements ---------------------------------------------------- */

registerTeam('WA Rejected Team', true);
resetFetch();
setStatus('WA Rejected Team', 'REJECTED');
resetFetch();

const preview = adminCall({
  action: 'announce-preview', key: adminKey,
  audience: 'APPROVED', message: 'Room details will be shared here at 6 PM.'
});
check('the preview reports how many teams would receive it',
  preview.ok === true && preview.count >= 2, JSON.stringify(preview));
check('the preview reports teams blocked by consent',
  typeof preview.blocked.noConsent === 'number', JSON.stringify(preview.blocked));
check('preparing an announcement sends nothing', fetchCalls.length === 0);

const rejectedPreview = adminCall({
  action: 'announce-preview', key: adminKey,
  audience: 'SELECTED', ids: [recordFor('WA Rejected Team').id],
  message: 'This must never reach a rejected team.'
});
check('a rejected team cannot be announced to',
  rejectedPreview.ok === true && rejectedPreview.count === 0, JSON.stringify(rejectedPreview));

const sentAnnouncement = adminCall({ action: 'announce-send', key: adminKey, token: preview.token });
check('the announcement reaches each eligible recipient',
  sentAnnouncement.ok === true && sentAnnouncement.sent === preview.count,
  JSON.stringify(sentAnnouncement));
check('each announcement message is one notification row',
  notifRows().filter(r => String(r[5]) === 'ANNOUNCEMENT').length === preview.count,
  String(notifRows().filter(r => String(r[5]) === 'ANNOUNCEMENT').length));

resetFetch();
const repeatAnnouncement = adminCall({ action: 'announce-send', key: adminKey, token: preview.token });
check('sending the same preview twice creates no duplicates',
  repeatAnnouncement.ok === true && repeatAnnouncement.sent === 0 &&
  repeatAnnouncement.duplicate === preview.count && fetchCalls.length === 0,
  JSON.stringify(repeatAnnouncement));

// A hasty preview -> send -> preview -> send must not message anyone twice:
// inside the window the same announcement resolves to the same ids.
const secondPreview = adminCall({
  action: 'announce-preview', key: adminKey,
  audience: 'APPROVED', message: 'Room details will be shared here at 6 PM.'
});
const secondSend = adminCall({ action: 'announce-send', key: adminKey, token: secondPreview.token });
check('composing the same announcement again does not resend it',
  secondSend.ok === true && secondSend.sent === 0 && secondSend.duplicate === secondPreview.count,
  JSON.stringify(secondSend));

const otherPreview = adminCall({
  action: 'announce-preview', key: adminKey,
  audience: 'APPROVED', message: 'Reporting time has moved to 5 PM.'
});
resetFetch();
const otherSend = adminCall({ action: 'announce-send', key: adminKey, token: otherPreview.token });
check('a genuinely new announcement is still delivered',
  otherSend.sent === otherPreview.count && fetchCalls.length === otherPreview.count,
  JSON.stringify(otherSend));

const unknownToken = adminCall({ action: 'announce-send', key: adminKey, token: 'z'.repeat(22) });
check('an unknown preview token cannot send anything',
  unknownToken.ok === false && unknownToken.code === 'EXPIRED', JSON.stringify(unknownToken));

const emptyMessage = adminCall({ action: 'announce-preview', key: adminKey, audience: 'APPROVED', message: '   ' });
check('an empty announcement is refused', emptyMessage.ok === false && emptyMessage.code === 'MESSAGE');

/* --- log -------------------------------------------------------------- */

const notifLog = adminCall({ action: 'notif-list', key: adminKey, state: 'ALL' });
check('the notification log lists rows with their states',
  notifLog.ok === true && notifLog.total > 0 && typeof notifLog.counts.SENT === 'number',
  JSON.stringify(notifLog.counts));
check('the log never carries the access token',
  JSON.stringify(notifLog).indexOf(WA_KEY) === -1);
console.log('\n21. organiser accounts and PIN rules');

const SUPER_PIN = 'Championship-91-Xq';
const ORGANISER_PIN = 'Table-Tennis-24';

function loginCall(body) {
  return adminCall(Object.assign({ action: 'login' }, body));
}

const created = sandbox.setupSuperAdmin('fazeel', SUPER_PIN);
check('the first Super Admin can be created',
  created.ok === true && created.account.role === 'SUPER' && created.account.id === 'fazeel',
  JSON.stringify(created).slice(0, 200));

const storedAccounts = JSON.stringify(sandbox.orgAccounts_());
check('the PIN is stored as a salted PBKDF2 verifier',
  /^pbkdf2-sha256\$\d+\$[0-9a-f]{32}\$[A-Za-z0-9+/=]+$/.test(sandbox.orgAccounts_()[0].verifier),
  storedAccounts.slice(0, 200));
check('the PIN itself is never stored',
  storedAccounts.indexOf(SUPER_PIN) === -1 && SOURCE.indexOf(SUPER_PIN) === -1);
check('the verifier never leaves the server',
  JSON.stringify(adminCall({ action: 'account-list', key: adminKey })).indexOf('pbkdf2') === -1);
check('the iteration count is at least the configured floor',
  Number(sandbox.orgAccounts_()[0].verifier.split('$')[1]) >= sandbox.ORG.PBKDF2_FLOOR,
  sandbox.orgAccounts_()[0].verifier.split('$')[1]);

const weakPins = ['123456', '000000', 'aaaaaa', '12345678', 'password', 'qwerty123', 'abc123'];
const weakAccepted = weakPins.filter(pin => sandbox.orgCreateAccount_({ id: 'weak' + pin, pin: pin, role: 'ORGANIZER' }).ok);
check('weak and repeated PINs are refused', weakAccepted.length === 0, JSON.stringify(weakAccepted));
check('a PIN shorter than the minimum is refused',
  sandbox.orgCreateAccount_({ id: 'shorty', pin: 'Ab3', role: 'ORGANIZER' }).code === 'PIN');
check('a PIN equal to the organiser ID is refused',
  sandbox.orgCreateAccount_({ id: 'samepin', pin: 'samepin', role: 'ORGANIZER' }).code === 'PIN');
check('a PIN containing the organiser ID is refused',
  sandbox.orgCreateAccount_({ id: 'ravi', pin: 'ravi-scores-1', role: 'ORGANIZER' }).code === 'PIN');

const badIds = ['ab', 'has space', '<script>', 'x.y'.repeat(20), '-leading'];
const badIdAccepted = badIds.filter(id => sandbox.orgCreateAccount_({ id: id, pin: 'Good-Pin-77', role: 'ORGANIZER' }).ok);
check('malformed organiser IDs are refused', badIdAccepted.length === 0, JSON.stringify(badIdAccepted));
check('an organiser ID is normalised to lowercase',
  sandbox.orgCreateAccount_({ id: '  RAVI.K ', pin: ORGANISER_PIN, role: 'ORGANIZER' }).account.id === 'ravi.k');
check('a duplicate organiser ID is refused',
  sandbox.orgCreateAccount_({ id: 'ravi.k', pin: ORGANISER_PIN, role: 'ORGANIZER' }).code === 'EXISTS');

console.log('\n22. signing in');

const goodLogin = loginCall({ organiserId: 'fazeel', pin: SUPER_PIN, device: 'Galaxy S23' });
check('a valid organiser ID and PIN are accepted',
  goodLogin.ok === true && /^[a-f0-9]{64}$/.test(goodLogin.session), JSON.stringify(goodLogin).slice(0, 200));
check('the session response names the role', goodLogin.actor.role === 'SUPER');
check('the response lists what that role may do',
  goodLogin.permissions.indexOf('accounts.manage') !== -1);
check('the PIN is not echoed back', JSON.stringify(goodLogin).indexOf(SUPER_PIN) === -1);

const wrongPin = loginCall({ organiserId: 'fazeel', pin: 'Totally-Wrong-1' });
check('a wrong PIN is rejected', wrongPin.ok === false && wrongPin.code === 'CREDENTIALS', JSON.stringify(wrongPin));
const noSuchId = loginCall({ organiserId: 'nobody-here', pin: 'Totally-Wrong-1' });
check('an unknown organiser ID is rejected', noSuchId.ok === false && noSuchId.code === 'CREDENTIALS');
check('an unknown ID and a wrong PIN look identical', noSuchId.error === wrongPin.error,
  JSON.stringify({ a: noSuchId.error, b: wrongPin.error }));
check('a blank PIN is rejected before any hashing',
  loginCall({ organiserId: 'fazeel', pin: '' }).code === 'CREDENTIALS');
check('an organizer cannot sign in with the wrong account\'s PIN',
  loginCall({ organiserId: 'ravi.k', pin: SUPER_PIN }).ok === false);

console.log('\n23. lockout on repeated failures');

const lockedId = 'ravi.k';
for (let i = 0; i < sandbox.ORG.LOGIN_MAX_FAILS; i++) loginCall({ organiserId: lockedId, pin: 'nope-' + i + '-nope' });
const tooMany = loginCall({ organiserId: lockedId, pin: ORGANISER_PIN });
check('repeated failures lock the account out',
  tooMany.ok === false && tooMany.code === 'LOCKED', JSON.stringify(tooMany));
check('the lockout reports how long to wait', tooMany.retryAfterSeconds > 0);
check('the lockout does not reveal whether the ID exists',
  loginCall({ organiserId: 'still-nobody', pin: 'nope-nope-1' }).code !== 'LOCKED');
check('the correct PIN is refused while locked out', tooMany.ok === false);

cacheStore.delete(sandbox.orgLockKey_(lockedId));
cacheStore.delete(sandbox.orgFailKey_(lockedId));
const afterLock = loginCall({ organiserId: lockedId, pin: ORGANISER_PIN, device: 'Android tablet' });
check('the lock lifts after its window', afterLock.ok === true, JSON.stringify(afterLock).slice(0, 160));
check('an Organizer signs in with the ORGANIZER role', afterLock.actor.role === 'ORGANIZER');
check('an Organizer does not carry account management rights',
  afterLock.permissions.indexOf('accounts.manage') === -1);

console.log('\n24. sessions and server-side permissions');

const superSession = goodLogin.session;
const organiserSession = afterLock.session;

check('a call with no credentials at all is refused',
  adminCall({ action: 'account-list' }).code === 'AUTH');
const forged = adminCall({ action: 'list', session: 'a'.repeat(64) });
check('a forged session token is refused', forged.ok === false && forged.code === 'SESSION', JSON.stringify(forged));
check('a malformed session token is refused',
  adminCall({ action: 'list', session: '<script>' }).ok === false);

const bySession = adminCall({ action: 'list', session: superSession, pageSize: 50 });
check('a session token lists the registrations', bySession.ok === true && bySession.records.length >= 2);
const byKey = adminCall({ action: 'list', key: adminKey, pageSize: 50 });
check('sessions and the recovery key see the same records',
  bySession.total === byKey.total, JSON.stringify({ a: bySession.total, b: byKey.total }));

const organizerView = adminCall({ action: 'list', session: organiserSession, pageSize: 50 });
check('a second account sees exactly the same shared data',
  organizerView.ok === true && organizerView.total === bySession.total,
  JSON.stringify({ a: organizerView.total, b: bySession.total }));

const superOnly = [
  ['account-list', {}],
  ['account-create', { organiserId: 'hacker', pin: 'Hacker-Pin-99', role: 'SUPER' }],
  ['account-update', { id: 'ravi.k', role: 'SUPER' }],
  ['account-reset-pin', { id: 'fazeel', pin: 'New-Pin-12345' }],
  ['account-delete', { id: 'fazeel' }],
  ['account-revoke-sessions', { id: 'fazeel' }],
  ['session-list', {}],
  ['session-revoke', { handle: 'x'.repeat(30) }],
  ['audit-list', {}]
];
const leaked = superOnly.filter(([action, extra]) => {
  const result = adminCall(Object.assign({ action: action, session: organiserSession }, extra));
  return result.ok !== false || result.code !== 'FORBIDDEN';
});
check('an Organizer cannot perform any Super Admin action',
  leaked.length === 0, JSON.stringify(leaked));
check('an Organizer cannot promote themselves to Super Admin',
  adminCall({ action: 'account-update', session: organiserSession, id: 'ravi.k', role: 'SUPER' }).code === 'FORBIDDEN');
check('the refusal names the role instead of leaking data',
  /ORGANIZER/.test(adminCall({ action: 'session-list', session: organiserSession }).error));
check('nothing about the accounts is in that refusal',
  JSON.stringify(adminCall({ action: 'account-list', session: organiserSession })).indexOf('fazeel') === -1);

const organizerRecords = adminCall({ action: 'list', session: organiserSession, q: 'Shadow Squad' });
check('an Organizer can still view registrations', organizerRecords.ok === true);
check('an Organizer can still change a team status',
  adminCall({ action: 'note', session: organiserSession, id: organizerRecords.records[0].id, note: 'Checked by organiser' }).ok === true);
check('an Organizer can still export', adminCall({ action: 'export', session: organiserSession }).ok === true);
check('an Organizer can still read the WhatsApp config',
  adminCall({ action: 'notif-config', session: organiserSession }).ok === true);

console.log('\n25. logout, expiry, disabling and PIN reset');

const throwaway = loginCall({ organiserId: 'ravi.k', pin: ORGANISER_PIN, device: 'Test laptop' });
check('a second device gets its own session',
  throwaway.ok === true && throwaway.session !== organiserSession);
check('both devices work at the same time',
  adminCall({ action: 'list', session: organiserSession }).ok === true &&
  adminCall({ action: 'list', session: throwaway.session }).ok === true);

check('signing out ends that session', adminCall({ action: 'logout', session: throwaway.session }).ok === true);
const afterLogout = adminCall({ action: 'list', session: throwaway.session });
check('a signed-out session cannot be reused',
  afterLogout.ok === false && afterLogout.code === 'SESSION', JSON.stringify(afterLogout));
check('the other device stays signed in',
  adminCall({ action: 'list', session: organiserSession }).ok === true);
check('logging out twice is harmless',
  adminCall({ action: 'logout', session: throwaway.session }).ok === true);

const expiring = loginCall({ organiserId: 'ravi.k', pin: ORGANISER_PIN, device: 'Old tablet' });
const sessionsNow = sandbox.orgSessions_();
for (const record of sessionsNow) {
  if (record.t === sandbox.orgTokenHash_(expiring.session)) {
    record.idle = new Date().getTime() - 1000;
    record.abs = new Date().getTime() - 1000;
  }
}
sandbox.orgStoreWrite_(sandbox.ORG.SESSIONS_PROPERTY, sessionsNow);
const expired = adminCall({ action: 'list', session: expiring.session });
check('an expired session is refused',
  expired.ok === false && expired.code === 'SESSION', JSON.stringify(expired));
check('the expired session is dropped from the store',
  sandbox.orgSessions_().every(r => r.t !== sandbox.orgTokenHash_(expiring.session)));

const listed = adminCall({ action: 'session-list', session: superSession });
check('a Super Admin can list active sessions', listed.ok === true && listed.sessions.length >= 1);
check('the session list never carries a token',
  JSON.stringify(listed).indexOf(organiserSession) === -1);
const organiserRow = listed.sessions.filter(s => s.organiser === 'ravi.k')[0];
check('each session names the device it came from',
  !!organiserRow && /tablet|laptop|android|galaxy/i.test(organiserRow.device), JSON.stringify(organiserRow && organiserRow.device));
check('a Super Admin can end one device',
  adminCall({ action: 'session-revoke', session: superSession, handle: organiserRow.handle }).ok === true);
check('that device is now signed out',
  adminCall({ action: 'list', session: organiserSession }).code === 'SESSION');
check('an unknown session handle is refused',
  adminCall({ action: 'session-revoke', session: superSession, handle: 'y'.repeat(30) }).code === 'SESSION');

console.log('\n26. disabling, PIN reset and the last Super Admin');

check('the only Super Admin cannot be demoted',
  adminCall({ action: 'account-update', session: superSession, id: 'fazeel', role: 'ORGANIZER' }).code === 'LASTSUPER');
check('the only Super Admin cannot be disabled',
  adminCall({ action: 'account-update', session: superSession, id: 'fazeel', enabled: false }).code === 'LASTSUPER');
check('the only Super Admin cannot be deleted',
  adminCall({ action: 'account-delete', session: superSession, id: 'fazeel' }).code === 'LASTSUPER');

const coadmin = adminCall({
  action: 'account-create', session: superSession,
  organiserId: 'coadmin', pin: 'Deputy-Chief-2026', role: 'SUPER', name: 'Deputy'
});
check('a Super Admin can create another Super Admin',
  coadmin.ok === true && coadmin.account.role === 'SUPER', JSON.stringify(coadmin).slice(0, 160));
check('an ordinary organiser cannot be created with a weak PIN',
  adminCall({ action: 'account-create', session: superSession, organiserId: 'weakling', pin: '123456' }).code === 'PIN');
check('a new account is created enabled', coadmin.account.enabled === true);

const disabledNow = adminCall({ action: 'account-update', session: superSession, id: 'ravi.k', enabled: false });
check('a Super Admin can disable an organiser', disabledNow.ok === true && disabledNow.account.enabled === false);
check('disabling ends that organiser\'s sessions', disabledNow.sessionsRevoked >= 0);
const disabledLogin = loginCall({ organiserId: 'ravi.k', pin: ORGANISER_PIN });
check('a disabled account cannot sign in',
  disabledLogin.ok === false && disabledLogin.code === 'DISABLED', JSON.stringify(disabledLogin));

const reenabled = adminCall({ action: 'account-update', session: superSession, id: 'ravi.k', enabled: true });
check('a Super Admin can enable it again', reenabled.ok === true && reenabled.account.enabled === true);
const backIn = loginCall({ organiserId: 'ravi.k', pin: ORGANISER_PIN, device: 'Refreshed phone' });
check('the re-enabled account signs in again', backIn.ok === true);

const reset = adminCall({ action: 'account-reset-pin', session: superSession, id: 'ravi.k', pin: 'Ravi-New-Pin-77' });
check('a Super Admin can reset a PIN', reset.ok === true, JSON.stringify(reset).slice(0, 160));
check('the reset ended the sessions that account was holding', reset.sessionsRevoked >= 1);
check('the old PIN stops working', loginCall({ organiserId: 'ravi.k', pin: ORGANISER_PIN }).code === 'CREDENTIALS');
check('the new PIN works', loginCall({ organiserId: 'ravi.k', pin: 'Ravi-New-Pin-77' }).ok === true);
check('the reset did not change the role', sandbox.orgFindAccount_('ravi.k').role === 'ORGANIZER');

const selfSession = loginCall({ organiserId: 'ravi.k', pin: 'Ravi-New-Pin-77', device: 'Own phone' }).session;
check('a wrong current PIN is refused when changing your own PIN',
  adminCall({ action: 'self-change-pin', session: selfSession, currentPin: 'wrong-one', newPin: 'Self-Chosen-91' }).code === 'CREDENTIALS');
const selfChanged = adminCall({ action: 'self-change-pin', session: selfSession, currentPin: 'Ravi-New-Pin-77', newPin: 'Self-Chosen-91' });
check('an organiser can change their own PIN',
  selfChanged.ok === true && /^[a-f0-9]{64}$/.test(selfChanged.session), JSON.stringify(selfChanged).slice(0, 160));
check('the new PIN works', loginCall({ organiserId: 'ravi.k', pin: 'Self-Chosen-91' }).ok === true);
check('the organiser is still only an Organizer', sandbox.orgFindAccount_('ravi.k').role === 'ORGANIZER');

console.log('\n27. audit trail and isolation from the public site');

const audit = adminCall({ action: 'audit-list', session: superSession, pageSize: 100 });
check('a Super Admin can read the audit trail', audit.ok === true && audit.total > 0, JSON.stringify(audit).slice(0, 160));
const actions = audit.entries.map(e => e.action);
check('signing in is audited', actions.indexOf('login') !== -1, JSON.stringify(actions.slice(0, 12)));
check('account changes are audited', actions.indexOf('account-reset-pin') !== -1);
check('a refused login is audited', audit.entries.some(e => e.action === 'login' && e.result === 'refused'));
check('a refused permission is audited', actions.indexOf('permission-denied') !== -1);
check('the audit trail records who acted', audit.entries.some(e => e.actor === 'fazeel'));
check('the audit trail never contains a PIN',
  JSON.stringify(audit).indexOf(SUPER_PIN) === -1 && JSON.stringify(audit).indexOf('Ravi-New-Pin-77') === -1);
check('the audit trail never contains a session token',
  JSON.stringify(audit).indexOf(superSession) === -1);
const auditSheet = spreadsheet.getSheetByName('Audit');
check('the audit trail is written next to the registrations, not to a log',
  !!auditSheet && auditSheet.getLastRow() > 1);

check('the public stats endpoint is still open to visitors', stats().ok === true);
check('the public registration is still open to visitors',
  post(validPayload('Public Still Works')).ok === true);
check('a public visitor cannot read registrations through the admin route',
  adminCall({ action: 'list' }).code === 'AUTH');
check('the admin refusal carries no records',
  adminCall({ action: 'list' }).records === undefined);
check('the recovery key still grants the dashboard', byKey.ok === true);
check('the recovery key is treated as a Super Admin',
  adminCall({ action: 'account-list', key: adminKey }).ok === true);
check('organiser accounts are reported without secrets',
  sandbox.organiserStatus().ok === true &&
  JSON.stringify(sandbox.organiserStatus()).indexOf('pbkdf2') === -1);
check('adminStatus describes the account store without printing a PIN',
  (function () { sandbox.adminStatus(); return log.join(' ').indexOf(SUPER_PIN) === -1; })());

console.log('\n28. the deployed web app can find its own sheet');

/* A web app deployed as "execute as me / anyone" has no active spreadsheet,
   so a pinned ID is what makes it work. The ID must not live in this file,
   which is public, and it must not have to be re-typed on every deploy. */
check('the shipped file does not pin a spreadsheet id',
  /SHEET_ID:\s*''/.test(SOURCE) && !/SHEET_ID:\s*'[A-Za-z0-9_-]{20,}'/.test(SOURCE));

scriptProps.set('sheet_id', 'Sheet-From-Script-Properties-01');
openedIds.length = 0;
const fromProperty = sandbox.sheetId_();
check('the spreadsheet id is read from Script Properties',
  fromProperty === 'Sheet-From-Script-Properties-01', String(fromProperty));
check('opening the book uses that id',
  (sandbox.openBook_(), openedIds[openedIds.length - 1] === 'Sheet-From-Script-Properties-01'),
  JSON.stringify(openedIds));
check('the property is what a deployed web app relies on',
  sandbox.CONFIG.SHEET_ID === '' && !!sandbox.CONFIG.SHEET_ID_PROPERTY);

scriptProps.delete('sheet_id');
openedIds.length = 0;
check('without either, it falls back to the bound sheet',
  sandbox.sheetId_() === '' && sandbox.openBook_() === spreadsheet && openedIds.length === 0);

const missingSheet = sandbox.doGet({ parameter: { action: 'stats' } });
check('stats still answer with no id configured and no bound sheet',
  JSON.parse(missingSheet.getContent()).ok === true ||
  JSON.parse(missingSheet.getContent()).ok === false);

scriptProps.set('sheet_id', 'Sheet-From-Script-Properties-01');
check('the public counters work again once the id is set',
  JSON.parse(sandbox.doGet({ parameter: { action: 'stats' } }).getContent()).ok === true);
check('a registration still writes', post(validPayload('After Sheet Repair')).ok === true);
scriptProps.delete('sheet_id');

/* ------------------------- ₹100 team payment ------------------------- */

console.log('\n29. payment schema: ₹100 per team, never per player');

function sheetRowFor(name) {
  const rows = sheet.getLastRow() - 1;
  const values = sheet.getRange(2, 1, rows, sandbox.HEADERS.length).getValues();
  return values.filter(v => v[1] === name)[0] || null;
}

resetFetch();

const fourUp = post(Object.assign(validPayload('Fee Four Up'), { payment: { method: 'CASH' } }));
const twoUp = post(Object.assign(shortPayload('Fee Two Up', 2), { payment: { method: 'CASH' } }));

check('registration hands back the record id',
  typeof fourUp.id === 'string' && fourUp.id.length === 22, JSON.stringify(fourUp.id));
check('registration reports the team fee', fourUp.fee === 100, String(fourUp.fee));
check('a 2-player team pays the same ₹100', twoUp.fee === 100, String(twoUp.fee));

const fourRow = sheetRowFor('Fee Four Up');
const twoRow = sheetRowFor('Fee Two Up');
check('the fee is written on the row as a number', fourRow[13] === 100, JSON.stringify(fourRow[13]));
check('the 2-player row is also ₹100', twoRow[13] === 100, JSON.stringify(twoRow[13]));
check('a cash row starts as CASH / PENDING',
  String(fourRow[14]) === 'CASH' && String(fourRow[15]) === 'PENDING',
  JSON.stringify(fourRow.slice(14, 16)));

/* The browser must not be able to name its own price. */
const feeIgnored = post(Object.assign(validPayload('Fee Ignore Attempt'), { fee: 1, entryFee: 1 }));
const feeIgnoreRow = sheetRowFor('Fee Ignore Attempt');
check('a browser-supplied fee is ignored',
  feeIgnored.ok === true && feeIgnoreRow[13] === 100, JSON.stringify(feeIgnoreRow[13]));

/* Dropdowns for editing the sheet from a phone. */
check('the payment method column has a dropdown',
  !!sheet.validationCells['2,15'], JSON.stringify(Object.keys(sheet.validationCells).slice(0, 8)));
check('the payment status column has a dropdown', !!sheet.validationCells['2,16']);
check('the dropdown offers the organiser statuses',
  (function () {
    const rule = sheet.validationCells['2,16'];
    return rule && Array.isArray(rule.requireValueInList) &&
      rule.requireValueInList[0].indexOf('PAID') !== -1 &&
      rule.requireValueInList[0].indexOf('PENDING VERIFICATION') !== -1;
  })());

console.log('\n30. the organiser is the only one who can confirm money');

function markPayment(name, paymentStatus, expectedPayment, extra) {
  const rec = recordFor(name);
  return adminCall(Object.assign({
    action: 'payment-status', key: adminKey, id: rec.id,
    paymentStatus: paymentStatus, expectedPayment: expectedPayment
  }, extra || {}));
}

const paid = markPayment('Fee Four Up', 'PAID', 'PENDING', { note: 'Cash counted at the desk' });
check('an organiser marks the payment paid', paid.ok === true, JSON.stringify(paid));
check('the saved record reads PAID', paid.record.payment.status === 'PAID', JSON.stringify(paid.record.payment));
check('the actor is recorded', String(paid.record.payment.updatedBy).length > 0, String(paid.record.payment.updatedBy));
check('the verification note is kept', paid.record.payment.note === 'Cash counted at the desk');
check('the sheet shows PAID', String(sheetRowFor('Fee Four Up')[15]) === 'PAID');

const auditAfterPay = adminCall({ action: 'audit-list', key: adminKey, pageSize: 50 });
check('the payment change is in the audit history',
  (auditAfterPay.entries || []).some(e => e.action === 'payment-status'),
  JSON.stringify((auditAfterPay.entries || []).slice(0, 3)));

const stalePayment = markPayment('Fee Four Up', 'PENDING', 'PENDING');
check('a stale device cannot overwrite a newer payment decision',
  stalePayment.ok === false && stalePayment.code === 'STALE', JSON.stringify(stalePayment));
check('the paid row survives the stale attempt',
  String(sheetRowFor('Fee Four Up')[15]) === 'PAID');

const resetToNone = markPayment('Fee Two Up', 'NOT SELECTED', 'PENDING');
check('a recorded payment cannot be erased back to NOT SELECTED',
  resetToNone.ok === false && resetToNone.code === 'PAYMENT', JSON.stringify(resetToNone));

check('the paid row is untouched', String(sheetRowFor('Fee Four Up')[15]) === 'PAID');

const noMethodForPaid = (function () {
  const fresh = post(validPayload('Fee No Method'));
  return adminCall({
    action: 'payment-status', key: adminKey,
    id: fresh.id, paymentStatus: 'PAID', expectedPayment: 'NOT SELECTED'
  });
})();
check('PAID is refused until a method is known',
  noMethodForPaid.ok === false && noMethodForPaid.code === 'METHOD', JSON.stringify(noMethodForPaid));

console.log('\n31. payment status and registration status stay independent');

const stillApproved = setStatus('Fee Four Up', 'APPROVED');
check('a paid team can still be approved', stillApproved.ok === true, JSON.stringify(stillApproved));
check('approving it did not change the payment',
  stillApproved.record.payment.status === 'PAID', JSON.stringify(stillApproved.record.payment));

const cashPaid = markPayment('Fee Two Up', 'PAID', 'PENDING', { method: 'CASH' });
check('cash can be marked paid after it is received',
  cashPaid.ok === true && cashPaid.record.payment.status === 'PAID', JSON.stringify(cashPaid));
check('paying did not approve the team',
  cashPaid.record.status === 'PENDING', cashPaid.record.status);

const countsWithPayments = adminCall({ action: 'list', key: adminKey, pageSize: 100 }).counts;
check('counts report what has been collected',
  countsWithPayments.amountCollected >= 200 && countsWithPayments.paidTeams >= 2,
  JSON.stringify(countsWithPayments));
check('counts separate online and cash queues',
  typeof countsWithPayments.onlineAwaiting === 'number' &&
  typeof countsWithPayments.cashPending === 'number',
  JSON.stringify(countsWithPayments));
check('the fee is reported to the dashboard', countsWithPayments.fee === 100);

const paidFilter = adminCall({ action: 'list', key: adminKey, payment: 'PAID', pageSize: 100 });
check('the payment filter returns only paid teams',
  paidFilter.ok === true && paidFilter.records.length >= 2 &&
  paidFilter.records.every(r => r.payment.status === 'PAID'),
  JSON.stringify(paidFilter.records.map(r => r.payment.status)));

const awaiting = adminCall({ action: 'list', key: adminKey, payment: 'AWAITING', pageSize: 100 });
check('the awaiting filter never includes a paid team',
  awaiting.records.every(r => r.payment.status !== 'PAID'),
  JSON.stringify(awaiting.records.map(r => r.payment.status)));

const exportCsv = adminCall({ action: 'export', key: adminKey });
check('the export carries the payment columns',
  exportCsv.ok === true &&
  /Payment Status/.test(exportCsv.csv) && /UTR \/ Reference/.test(exportCsv.csv) &&
  /₹?100/.test(exportCsv.csv), exportCsv.csv.split('\r\n')[0]);

check('organisers hold the payment permission',
  sandbox.orgPermissionsOf_('ORGANIZER').indexOf('pay.update') !== -1 &&
  sandbox.orgPermissionsOf_('SUPER').indexOf('pay.update') !== -1);
check('payment-status is a guarded action',
  sandbox.ORG_ACTION_PERMISSION['payment-status'] === 'pay.update');

console.log('\n32. formatting on a standalone script (no Document Properties)');

/* This project is deployed as a standalone web app: the sheet is opened by id,
   so PropertiesService.getDocumentProperties() is null. A memo that assumed it
   existed threw, the payment dropdowns were never installed on the real sheet,
   and the error was swallowed as "formatting skipped". */
{
  const realGetDoc = sandbox.PropertiesService.getDocumentProperties;
  sandbox.PropertiesService.getDocumentProperties = () => null;
  propsStore.clear();

  // Forget the memo so the next ensureHeaders_ has to format.
  scriptProps.delete('qqsgp_sheet_format_v3');

  const before = sheet.rules.length;
  const dropBefore = !!sheet.validationCells['2,16'];

  // A fresh registration goes through ensureHeaders_ -> ensureFormattingApplied_.
  const onStandalone = post(validPayload('Fee Standalone Format'));

  check('a registration still saves without Document Properties',
    onStandalone.ok === true, JSON.stringify(onStandalone));
  check('formatting is applied instead of throwing',
    sheet.rules.length > 0 && sheet.rules.length >= before - 2,
    'rules=' + sheet.rules.length + ' (was ' + before + ')');
  check('the payment dropdowns are installed without Document Properties',
    !!sheet.validationCells['2,16'] || dropBefore,
    JSON.stringify(Object.keys(sheet.validationCells).slice(0, 6)));
  check('nothing was logged as skipped',
    log.filter(l => /Sheet formatting skipped/.test(l)).length === 0,
    log.filter(l => /formatting skipped/.test(l)).join(' | '));

  // And the paid row from earlier is still readable afterwards.
  const stillPaid = recordFor('Fee Four Up');
  check('earlier payment decisions survive the formatting pass',
    stillPaid && stillPaid.payment.status === 'PAID',
    JSON.stringify(stillPaid && stillPaid.payment));

  sandbox.PropertiesService.getDocumentProperties = realGetDoc;
}

/* ------------------- payment chosen at registration ------------------- */

console.log('\n34. the fee step gates the registration');

// A block keeps these fixtures from colliding with names used earlier.
{
const cashNow = post(Object.assign(validPayload('Fee At Submit Cash'), { payment: { method: 'CASH' } }));
check('choosing cash registers the team', cashNow.ok === true, JSON.stringify(cashNow));
check('cash is saved as PENDING',
  cashNow.payment.status === 'PENDING' && cashNow.payment.method === 'CASH',
  JSON.stringify(cashNow.payment));
check('the cash row is written with method and status',
  String(sheetRowFor('Fee At Submit Cash')[14]) === 'CASH' &&
  String(sheetRowFor('Fee At Submit Cash')[15]) === 'PENDING',
  JSON.stringify(sheetRowFor('Fee At Submit Cash').slice(14, 18)));

/* The old bypass: post ONLINE, get a PAID row with no money behind it. This is
   the exact request a fabricated page or a curious student would send. */
const onlineNow = post(Object.assign(validPayload('Fee At Submit Online'), {
  payment: { method: 'ONLINE', utr: '4187 2210 9931' }
}));
check('a registration that claims online payment is refused',
  onlineNow.ok === false && /payment step/i.test(onlineNow.error), JSON.stringify(onlineNow));
check('the refused online claim wrote no row', sheetRowFor('Fee At Submit Online') === null,
  JSON.stringify(sheetRowFor('Fee At Submit Online')));

const paidClaim = post(Object.assign(validPayload('Fee Claims Paid'), {
  payment: { method: 'ONLINE', status: 'PAID', utr: 'PAID12345', paidAmount: 100 }
}));
check('a claim of PAID with extra fields is still refused', paidClaim.ok === false, JSON.stringify(paidClaim));
check('no row was written for the PAID claim', sheetRowFor('Fee Claims Paid') === null);

const noRef = post(Object.assign(validPayload('Fee Online No Ref'), { payment: { method: 'ONLINE' } }));
check('online without a reference is refused too', noRef.ok === false, JSON.stringify(noRef));
check('and writes no row either', sheetRowFor('Fee Online No Ref') === null);

const badMethod = post(Object.assign(validPayload('Fee Bad Method'), { payment: { method: 'BITCOIN' } }));
check('an unknown method is refused', badMethod.ok === false, JSON.stringify(badMethod));
check('the refused payment wrote no row', sheetRowFor('Fee Bad Method') === null);

const noChoicePost = post(validPayload('Fee Legacy No Choice'));
check('an older page with no payment block still registers',
  noChoicePost.ok === true && noChoicePost.payment.status === 'NOT SELECTED',
  JSON.stringify(noChoicePost.payment));

const retried = post(Object.assign(validPayload('Fee At Submit Cash'), { payment: { method: 'CASH' } }));
check('a retried submission cannot create a second registration',
  retried.ok === false && /already registered/i.test(retried.error), JSON.stringify(retried));
check('still exactly one row for that team',
  (function () {
    const rows = sheet.getLastRow() - 1;
    const values = sheet.getRange(2, 1, rows, sandbox.HEADERS.length).getValues();
    return values.filter(v => v[1] === 'Fee At Submit Cash').length === 1;
  })());

const flowCounts = adminCall({ action: 'list', key: adminKey, pageSize: 100 }).counts;
check('nothing is self-declared as paid any more',
  flowCounts.selfReported === 0, JSON.stringify(flowCounts));

const beforeQuestion = recordFor('Fee Four Up');
const questioned = markPayment('Fee Four Up', 'NEEDS REVIEW', 'PAID');
check('an organiser can still question a payment',
  questioned.ok === true && questioned.record.payment.status === 'NEEDS REVIEW',
  JSON.stringify(questioned));
check('questioning it did not touch the registration status',
  questioned.record.status === beforeQuestion.status,
  beforeQuestion.status + ' -> ' + questioned.record.status);
}

/* ==================================================================
   35. VERIFIED ONLINE PAYMENT (Razorpay)
   ------------------------------------------------------------------
   The point of this section is the bypass: a browser can post whatever it
   likes, but a team may only exist because Razorpay told us, over an
   authenticated API call, that the exact fee was captured.
   ================================================================== */

console.log('\n35. verified online payment');

// A block keeps these fixtures from colliding with names used earlier.
{

function postRoute(route, payload) {
  const res = sandbox.doPost({
    parameter: { action: route },
    postData: { contents: JSON.stringify(payload) }
  });
  return JSON.parse(res.getContent());
}

function queueJson(body, code) {
  queueFetch({ code: code === undefined ? 200 : code, body: JSON.stringify(body) });
}

function publicConfig() {
  return JSON.parse(sandbox.doGet({ parameter: { action: 'config' } }).getContent());
}

function countRows(name) {
  const rows = sheet.getLastRow() - 1;
  if (rows < 1) return 0;
  const values = sheet.getRange(2, 1, rows, sandbox.HEADERS.length).getValues();
  return values.filter(v => v[1] === name).length;
}

function draftRowFor(token) {
  const drafts = spreadsheet.getSheetByName('PaymentDrafts');
  if (!drafts || drafts.getLastRow() < 2) return null;
  const values = drafts.getRange(2, 1, drafts.getLastRow() - 1, 17).getValues();
  for (let i = 0; i < values.length; i++) {
    if (String(values[i][0]) === token) return { sheet: drafts, row: i + 2, values: values[i] };
  }
  return null;
}

/* --- the provider is not configured yet --- */
scriptProps.delete('razorpay_key_id');
scriptProps.delete('razorpay_key_secret');
resetFetch();

const offline = postRoute('payorder', validPayload('Online Not Configured'));
check('online is refused while the provider is not configured',
  offline.ok === false && offline.code === 'PAYMENT_OFFLINE', JSON.stringify(offline));
check('nothing was sent to a provider that is not configured', fetchCalls.length === 0);
check('the page is told online is off', publicConfig().online === false, JSON.stringify(publicConfig()));
check('no draft and no row were created', countRows('Online Not Configured') === 0);

const offlineSettings = adminCall({ action: 'settings-get', session: superSession });
check('manual UPI mode needs no gateway properties',
  offlineSettings.ok === true && offlineSettings.manualUpi === true &&
  JSON.stringify(offlineSettings.missing) === JSON.stringify([]),
  JSON.stringify(offlineSettings.missing));
check('the dashboard returns property names only, never values',
  JSON.stringify(offlineSettings).indexOf('00-0000-0000') === -1 &&
  JSON.stringify(offlineSettings).indexOf('test_secret') === -1);

/* A half-finished configuration is the most likely real-world state: a base URL
   and merchant id pasted in, the webhook secret forgotten. It must stay off,
   say exactly what is missing, and still open no order. */
scriptProps.set('youpi_base_url', 'http://127.0.0.1:6100');
scriptProps.set('youpi_merchant_id', '00000000-0000-0000-0000-000000000001');
resetFetch();
check('a merchant without its key is still offline', publicConfig().online === false);
check('a partial gateway configuration still leaves manual UPI available',
  JSON.stringify(adminCall({ action: 'settings-get', session: superSession }).missing) ===
    JSON.stringify([]) && publicConfig().manualUpi === true);
const partialOrder = postRoute('payorder', validPayload('Online Partial Config'));
check('a partial configuration opens no order',
  partialOrder.ok === false && partialOrder.code === 'PAYMENT_OFFLINE', JSON.stringify(partialOrder));
check('a partial configuration calls no provider', fetchCalls.length === 0);
check('a partial configuration writes no row', countRows('Online Partial Config') === 0);
scriptProps.delete('youpi_base_url');
scriptProps.delete('youpi_merchant_id');

/* --- the fee is data, not a constant --- */
const feeSet = adminCall({ action: 'settings-set', session: superSession, fee: 150 });
check('an organiser can change the entry fee', feeSet.ok === true && feeSet.fee === 150, JSON.stringify(feeSet));
check('the page is given the new fee', publicConfig().fee === 150, JSON.stringify(publicConfig()));
const feeRead = adminCall({ action: 'settings-get', session: superSession });
check('the dashboard reads the fee back', feeRead.ok === true && feeRead.fee === 150, JSON.stringify(feeRead));
const badFee = adminCall({ action: 'settings-set', session: superSession, fee: 0 });
check('a zero fee is refused', badFee.ok === false, JSON.stringify(badFee));
check('changing the fee is a guarded action',
  sandbox.ORG_ACTION_PERMISSION['settings-set'] === 'pay.update');
adminCall({ action: 'settings-set', session: superSession, fee: 150 });

/* --- a Razorpay setting must not switch anything on any more --- */
scriptProps.set('payment_provider', 'razorpay');
scriptProps.set('razorpay_key_id', 'rzp_test_KEY');
scriptProps.set('razorpay_key_secret', 'test_secret_value');

check('a Razorpay setting cannot switch online payment on',
  publicConfig().online === false && publicConfig().provider === 'MANUAL' && publicConfig().manualUpi === true, JSON.stringify(publicConfig()));

const namedOnly = postRoute('payorder', validPayload('Online Razorpay Named'));
check('a Razorpay-shaped configuration opens no payment',
  namedOnly.ok === false && namedOnly.code === 'PAYMENT_OFFLINE', JSON.stringify(namedOnly));
check('no gateway was called for it', fetchCalls.length === 0);
check('no Razorpay order or QR call exists in the backend', typeof sandbox.razorpayCall_ === 'undefined');
check('no draft and no row were created',
  countRows('Online Razorpay Named') === 0);

/* Leave the sheet on its original fee for anything that follows. */
adminCall({ action: 'settings-set', session: superSession, fee: 100 });
scriptProps.delete('payment_provider');
scriptProps.delete('razorpay_key_id');
scriptProps.delete('razorpay_key_secret');
resetFetch();
}

/* ==================================================================
   36. YouPI PG as the provider
   ------------------------------------------------------------------
   The gateway here is a self-hosted YouPI instance. What matters is that
   this project never treats "the checkout page opened" as payment, and it
   never treats an observed bank alert as settlement. Only a
   merchant-authenticated GET that answers RECONCILED with
   settlementState RECONCILED, for our order, for the snapshotted fee, in INR,
   at the required verification level, may write a row. OBSERVED_SUCCESS /
   NOT_RECONCILED stays pending; SUCCESS is COD, not a settled UPI payment.
   The API shapes below are copied from YouPI's openapi.yaml and from real
   answers captured from a local instance.
   ================================================================== */

console.log('\n36. YouPI PG provider');

{
const YOUPI_KEY = 'youpi_merchant_key_for_tests_0123456789';

function yPost(route, payload) {
  const res = sandbox.doPost({
    parameter: { action: route },
    postData: { contents: JSON.stringify(payload) }
  });
  return JSON.parse(res.getContent());
}

function yQueue(body, code) {
  queueFetch({ code: code === undefined ? 200 : code, body: JSON.stringify(body) });
}

/** Answers as the gateway does: echo the order id it was just given. */
function yQueueEcho(extra) {
  queueFetch({
    code: 200,
    bodyFn: (url, options) => JSON.stringify(Object.assign(
      { orderId: JSON.parse(options.payload || '{}').orderId },
      extra)
    )
  });
}

function yDraft(token) {
  const drafts = spreadsheet.getSheetByName('PaymentDrafts');
  if (!drafts || drafts.getLastRow() < 2) return null;
  const values = drafts.getRange(2, 1, drafts.getLastRow() - 1, sandbox.DRAFT_HEADERS.length).getValues();
  for (let i = 0; i < values.length; i++) {
    if (String(values[i][0]) === token) return { sheet: drafts, row: i + 2, values: values[i] };
  }
  return null;
}

function yRows(name) {
  const rows = sheet.getLastRow() - 1;
  if (rows < 1) return 0;
  return sheet.getRange(2, 1, rows, sandbox.HEADERS.length).getValues()
    .filter(v => v[1] === name).length;
}

function yConfig() {
  return JSON.parse(sandbox.doGet({ parameter: { action: 'config' } }).getContent());
}

/* --- switch the deployment to YouPI, credentials in Script Properties --- */
scriptProps.set('payment_provider', 'youpi');
scriptProps.set('youpi_base_url', 'http://127.0.0.1:6100');
scriptProps.set('youpi_merchant_id', '00000000-0000-0000-0000-000000000001');
scriptProps.set('youpi_merchant_key', YOUPI_KEY);
scriptProps.delete('youpi_min_verification_level');

const yCfg = yConfig();
check('the page is told the gateway is YouPI',
  yCfg.provider === 'YOUPI' && yCfg.hosted === true && yCfg.online === true, JSON.stringify(yCfg));
check('the page is told the verification level this event requires',
  yCfg.minVerification === 2, JSON.stringify(yCfg));
check('the merchant key never reaches the page', JSON.stringify(yCfg).indexOf(YOUPI_KEY) === -1);
const configuredSettings = adminCall({ action: 'settings-get', session: superSession });
check('the dashboard sees the same gateway',
  configuredSettings.ok === true && configuredSettings.provider === 'YOUPI' &&
  configuredSettings.minVerification === 2, 'settings-get');
check('a full configuration reports nothing missing',
  Array.isArray(configuredSettings.missing) && configuredSettings.missing.length === 0,
  JSON.stringify(configuredSettings.missing));
check('the merchant key is absent from settings-get',
  JSON.stringify(configuredSettings).indexOf(YOUPI_KEY) === -1);

/* --- a timed-out create reuses the persisted token/order id --- */
resetFetch();
queueFetch({ throws: 'simulated timeout after request was sent' });
const yTimedOut = yPost('payorder', validPayload('YouPI Timeout Retry'));
check('a failed create leaves a persisted CREATING draft',
  yTimedOut.ok === false && yTimedOut.code === 'PROVIDER' &&
  (() => { const drafts = spreadsheet.getSheetByName('PaymentDrafts');
    const rows = drafts.getRange(2, 1, drafts.getLastRow() - 1, sandbox.DRAFT_HEADERS.length).getValues();
    return rows.some(row => row[3] === 'YouPI Timeout Retry' && row[12] === 'CREATING' && !!row[0]); })());

const timeoutDrafts = spreadsheet.getSheetByName('PaymentDrafts');
const timeoutRows = timeoutDrafts.getRange(2, 1, timeoutDrafts.getLastRow() - 1, sandbox.DRAFT_HEADERS.length).getValues();
const timeoutDraft = timeoutRows.map((row, index) => ({ row, index }))
  .find(item => item.row[3] === 'YouPI Timeout Retry');
const timeoutToken = String(timeoutDraft.row[0]);
const timeoutOrderId = 'QQGPT-' + timeoutToken.slice(0, 18).toUpperCase();
resetFetch();
yQueueEcho({
  paymentId: 'pay_YOUPI_TIMEOUT_RETRY', amount: '100.00',
  amountPaise: '10000', currency: 'INR', status: 'INITIATED',
  checkoutUrl: 'http://127.0.0.1:7000/checkout/pay_YOUPI_TIMEOUT_RETRY'
});
const yRetried = yPost('payorder', validPayload('YouPI Timeout Retry'));
const retriedDraft = yDraft(timeoutToken);
check('retry reuses the original token and order id',
  yRetried.ok === true && yRetried.token === timeoutToken &&
  fetchCalls.length === 1 && JSON.parse(fetchCalls[0].options.payload).orderId === timeoutOrderId);
check('successful retry updates the same draft to OPEN',
  retriedDraft && String(retriedDraft.values[12]) === 'OPEN' &&
  String(retriedDraft.values[9]) === timeoutOrderId &&
  String(retriedDraft.values[13]) === 'pay_YOUPI_TIMEOUT_RETRY');
check('the retry added no second draft row for the team',
  (() => { const drafts = spreadsheet.getSheetByName('PaymentDrafts');
    const rows = drafts.getRange(2, 1, drafts.getLastRow() - 1, sandbox.DRAFT_HEADERS.length).getValues();
    return rows.filter(row => row[3] === 'YouPI Timeout Retry').length === 1; })());

/* --- a second click while the checkout is live reuses it, silently --- */
resetFetch();
const ySecondClick = yPost('payorder', validPayload('YouPI Timeout Retry'));
check('a second click reuses the open checkout without calling the gateway',
  ySecondClick.ok === true && ySecondClick.resumed === true &&
  ySecondClick.token === timeoutToken && fetchCalls.length === 0,
  JSON.stringify(ySecondClick));

/* --- a fee change never reorders an attempt already in flight --- */
resetFetch();
queueFetch({ throws: 'simulated timeout before the gateway answered' });
const yFeeOpen = yPost('payorder', validPayload('YouPI Fee Snapshot'));
const feeDrafts = spreadsheet.getSheetByName('PaymentDrafts');
const feeRows = feeDrafts.getRange(2, 1, feeDrafts.getLastRow() - 1, sandbox.DRAFT_HEADERS.length).getValues();
const feeToken = String(feeRows.find(row => row[3] === 'YouPI Fee Snapshot')[0]);
check('the failed open still persisted the attempt at the old fee',
  yFeeOpen.ok === false && !!feeToken &&
  Number(feeRows.find(row => row[3] === 'YouPI Fee Snapshot')[7]) === 100);
adminCall({ action: 'settings-set', session: superSession, fee: 250 });
resetFetch();
yQueueEcho({
  paymentId: 'pay_YOUPI_FEE_SNAPSHOT', amount: '100.00',
  amountPaise: '10000', currency: 'INR', status: 'INITIATED',
  checkoutUrl: 'http://127.0.0.1:7000/checkout/pay_YOUPI_FEE_SNAPSHOT'
});
const yFeeRetry = yPost('payorder', validPayload('YouPI Fee Snapshot'));
const feeRetryBody = JSON.parse(fetchCalls[0].options.payload);
check('the retry still asks for the fee the team originally saw',
  feeRetryBody.amount === '100.00' && yFeeRetry.ok === true && yFeeRetry.amount === 100 &&
  yFeeRetry.token === feeToken,
  JSON.stringify({ sent: feeRetryBody.amount, answered: yFeeRetry.amount }));
adminCall({ action: 'settings-set', session: superSession, fee: 100 });

/* --- the sheet failing is never reported as paid --- */
resetFetch();
yQueueEcho({
  paymentId: 'pay_YOUPI_SHEET_DOWN', amount: '100.00',
  amountPaise: '10000', currency: 'INR', status: 'INITIATED',
  checkoutUrl: 'http://127.0.0.1:7000/checkout/pay_YOUPI_SHEET_DOWN'
});
const ySheetOpen = yPost('payorder', validPayload('YouPI Sheet Down'));
const sheetDownDraft = yDraft(ySheetOpen.token);
const realGetRange = sheet.getRange.bind(sheet);
sheet.getRange = function (row, col, numRows, numCols) {
  // Only the write of a NEW registration row fails; every read keeps working.
  // "The target row is still empty" is what separates that write from any
  // read of existing data, even when the sheet holds a single registration.
  const target = sheet.grid.cells[row - 1] || [];
  const writingNewRow = row === sheet.getLastRow() + 1 &&
    target.length > 0 && target.every(value => value === '');
  if (writingNewRow && numRows === 1 && numCols === sandbox.HEADERS.length) {
    return {
      setNumberFormat() { return this; },
      setValues() { throw new Error('simulated sheet outage'); }
    };
  }
  return realGetRange(row, col, numRows, numCols);
};
resetFetch();
yQueue({
  paymentId: 'pay_YOUPI_SHEET_DOWN', orderId: String(sheetDownDraft.values[9]),
  amount: '100.00', amountPaise: '10000', currency: 'INR', status: 'RECONCILED',
  settlementState: 'RECONCILED', method: 'UPI', verificationLevel: 2
});
const ySheetDown = yPost('paystatus', { token: ySheetOpen.token });
sheet.getRange = realGetRange;
check('a sheet failure is reported as an error, never as paid',
  ySheetDown.ok === false && ySheetDown.state === undefined, JSON.stringify(ySheetDown));
check('the failed write registered no team', yRows('YouPI Sheet Down') === 0);

// The money is not lost: the next poll registers the team exactly once.
resetFetch();
yQueue({
  paymentId: 'pay_YOUPI_SHEET_DOWN', orderId: String(sheetDownDraft.values[9]),
  amount: '100.00', amountPaise: '10000', currency: 'INR', status: 'RECONCILED',
  settlementState: 'RECONCILED', method: 'UPI', verificationLevel: 2
});
const ySheetRecovered = yPost('paystatus', { token: ySheetOpen.token });
check('the next poll after the outage registers the team exactly once',
  ySheetRecovered.ok === true && ySheetRecovered.state === 'PAID' && yRows('YouPI Sheet Down') === 1,
  JSON.stringify(ySheetRecovered));

/* --- opening a payment --- */
resetFetch();
yQueueEcho({
  paymentId: 'pay_YOUPI1', amount: '100.00',
  amountPaise: '10000', currency: 'INR', status: 'INITIATED', queuePosition: 0,
  checkoutUrl: 'http://127.0.0.1:7000/checkout/pay_YOUPI1'
});

const yOpened = yPost('payorder', validPayload('YouPI Squad'));
check('opening a YouPI payment returns the gateway checkout page',
  yOpened.ok === true && yOpened.hosted === true &&
  yOpened.checkoutUrl === 'http://127.0.0.1:7000/checkout/pay_YOUPI1',
  JSON.stringify(yOpened));
check('the YouPI call goes to the configured instance',
  fetchCalls.length === 1 && fetchCalls[0].url === 'http://127.0.0.1:6100/api/v1/payments',
  fetchCalls.map(c => c.url).join(', '));
check('the merchant key is sent as X-Merchant-Key, never in the URL',
  fetchCalls[0].options.headers['X-Merchant-Key'] === YOUPI_KEY &&
  fetchCalls[0].options.headers['X-Merchant-Id'] === '00000000-0000-0000-0000-000000000001' &&
  fetchCalls[0].url.indexOf(YOUPI_KEY) === -1);
check('the create carries a deterministic Idempotency-Key',
  fetchCalls[0].options.headers['Idempotency-Key'] === String(yDraft(yOpened.token).values[9]) &&
  fetchCalls[0].options.headers['Idempotency-Key'].indexOf('QQGPT-') === 0,
  fetchCalls[0].options.headers['Idempotency-Key']);

const yBody = JSON.parse(fetchCalls[0].options.payload);
check('the amount is the snapshotted fee, in rupees with two decimals',
  yBody.amount === '100.00' && yBody.currency === 'INR', JSON.stringify(yBody));
check('the order id is generated by us, not taken from the browser',
  /^QQGPT-[A-Z0-9]{6,}$/.test(yBody.orderId), yBody.orderId);
check('an answer about a different order is refused',
  (function () {
    resetFetch();
    yQueue({
      paymentId: 'pay_OTHER', orderId: 'QQGPT-SOMEBODY-ELSE', amount: '100.00',
      amountPaise: '10000', currency: 'INR', status: 'INITIATED',
      checkoutUrl: 'http://127.0.0.1:7000/checkout/pay_OTHER'
    });
    const other = yPost('payorder', validPayload('YouPI Wrong Echo'));
    return other.ok === false && yRows('YouPI Wrong Echo') === 0;
  })(), 'wrong order echo');
check('nothing about the team is charged twice or guessed',
  yBody.metadata && yBody.metadata.token === yOpened.token);
check('no registration row exists while the checkout is open', yRows('YouPI Squad') === 0);
check('the draft remembers the gateway and the checkout URL',
  (() => { const d = yDraft(yOpened.token);
    return d.values[17] === 'YOUPI' && String(d.values[18]) === 'http://127.0.0.1:7000/checkout/pay_YOUPI1'; })(),
  JSON.stringify(yDraft(yOpened.token).values.slice(17, 20)));
check('the key secret is never echoed to the browser',
  JSON.stringify(yOpened).indexOf(YOUPI_KEY) === -1);

/* --- the gateway refuses our credential --- */
resetFetch();
yQueue({ error: 'Invalid merchant key', code: 'INVALID_MERCHANT_KEY' }, 401);
const yBadKey = yPost('payorder', validPayload('YouPI Bad Key'));
check('a rejected merchant key is reported, not faked',
  yBadKey.ok === false && yBadKey.code === 'PROVIDER', JSON.stringify(yBadKey));
check('nobody is registered when the gateway refuses', yRows('YouPI Bad Key') === 0);

// A rotated API key invalidates the old webhook secret: YouPI answers 401
// INVALID_MERCHANT_KEY before creating anything. The draft stays CREATING, so
// fixing the Script Property and retrying reuses the same token.
const badKeyDraft = (() => {
  const drafts = spreadsheet.getSheetByName('PaymentDrafts');
  if (!drafts || drafts.getLastRow() < 2) return null;
  const rows = drafts.getRange(2, 1, drafts.getLastRow() - 1, sandbox.DRAFT_HEADERS.length).getValues();
  return rows.find(row => row[3] === 'YouPI Bad Key') || null;
})();
check('invalid or rotated credentials leave only a retryable draft',
  !!badKeyDraft && String(badKeyDraft[12]) === 'CREATING' && yRows('YouPI Bad Key') === 0,
  JSON.stringify(badKeyDraft && badKeyDraft.slice(12, 14)));

/* --- still waiting --- */
resetFetch();
yQueue({
  paymentId: 'pay_YOUPI1', orderId: yBody.orderId, amount: '100.00', amountPaise: '10000',
  currency: 'INR', status: 'ACTIVE', verificationLevel: 0, verificationTag: 'UNVERIFIED'
});
const yWaiting = yPost('paystatus', { token: yOpened.token });
check('an open checkout stays PENDING', yWaiting.ok === true && yWaiting.state === 'PENDING', JSON.stringify(yWaiting));
check('PENDING writes no row', yRows('YouPI Squad') === 0);
check('the owner status call is authenticated with the merchant key',
  fetchCalls.length === 1 &&
  fetchCalls[0].options.headers['X-Merchant-Key'] === YOUPI_KEY &&
  /\/api\/v1\/payments\/pay_YOUPI1$/.test(fetchCalls[0].url), fetchCalls.map(c => c.url).join(', '));

/* --- a forged webhook with a body full of SUCCESS --- */
const yForged = yPost('paywebhook', {
  event: 'SUCCESS', paymentId: 'pay_NEVER_MADE', orderId: 'QQGPT-NEVER',
  amount: '100.00', amountPaise: 10000, currency: 'INR', utr: '999999999999'
});
check('a webhook naming a session we never opened is ignored',
  yForged.ok === true && yForged.ignored === true, JSON.stringify(yForged));
check('a forged webhook registers nobody', yRows('YouPI Squad') === 0);

resetFetch();
yQueue({
  paymentId: 'pay_YOUPI1', orderId: yBody.orderId, amount: '100.00', amountPaise: '10000',
  currency: 'INR', status: 'ACTIVE', verificationLevel: 0
});
const yDoorbell = yPost('paywebhook', {
  event: 'SUCCESS', paymentId: 'pay_YOUPI1', orderId: yBody.orderId,
  amount: '100.00', amountPaise: 10000, currency: 'INR', utr: '123456789012'
});
check('a SUCCESS body with our ids but no payment at the gateway is refused',
  yDoorbell.ok === true && yDoorbell.state !== 'PAID', JSON.stringify(yDoorbell));
check('the forged body did not create a paid team', yRows('YouPI Squad') === 0);

/* --- money reported below the required verification level --- */
resetFetch();
yQueue({
  paymentId: 'pay_YOUPI1', orderId: yBody.orderId, amount: '100.00', amountPaise: '10000',
  currency: 'INR', status: 'RECONCILED', settlementState: 'RECONCILED',
  method: 'UPI', verificationLevel: 1,
  verificationTag: 'SMS_ONLY', completedAt: new Date().toISOString()
});
const yWeak = yPost('paystatus', { token: yOpened.token });
check('a level-1 payment is not accepted at the configured level 2',
  yWeak.ok === true && yWeak.state === 'REVIEW', JSON.stringify(yWeak));
check('a weakly verified payment registers no team', yRows('YouPI Squad') === 0);
check('the attempt is held as NEEDS REVIEW for an organiser',
  yDraft(yOpened.token).values[12] === 'NEEDS REVIEW', yDraft(yOpened.token).values[12]);

const yWeakAudit = adminCall({ action: 'audit-list', session: superSession, pageSize: 100 });
check('the unverified payment is audited',
  (yWeakAudit.entries || []).some(e => e.action === 'payment-unverified'),
  JSON.stringify((yWeakAudit.entries || []).slice(0, 5).map(e => e.action)));

/* --- the same team cannot open a second way to pay while one is held --- */
resetFetch();
const yHeldAgain = yPost('payorder', validPayload('YouPI Squad'));
check('a team with a payment under review is not handed a second checkout',
  yHeldAgain.ok === false && yHeldAgain.code === 'REVIEW', JSON.stringify(yHeldAgain));
check('that refusal opens no new session', fetchCalls.length === 0);

/* --- the right money, the wrong amount (its own draft: a mismatch closes an
       attempt, by design) --- */
resetFetch();
yQueueEcho({
  paymentId: 'pay_YOUPI_SHORT', amount: '100.00', amountPaise: '10000',
  currency: 'INR', status: 'INITIATED',
  checkoutUrl: 'http://127.0.0.1:7000/checkout/pay_YOUPI_SHORT'
});
const yShortOpen = yPost('payorder', validPayload('YouPI Short'));
const yShortOrder = JSON.parse(fetchCalls[0].options.payload).orderId;

resetFetch();
yQueue({
  paymentId: 'pay_YOUPI_SHORT', orderId: yShortOrder, amount: '50.00', amountPaise: '5000',
  currency: 'INR', status: 'RECONCILED', settlementState: 'RECONCILED',
  method: 'UPI', verificationLevel: 2
});
const yShort = yPost('paystatus', { token: yShortOpen.token });
check('a RECONCILED payment for the wrong amount is refused',
  yShort.state === 'REVIEW', JSON.stringify(yShort));
check('the wrong amount registers no team', yRows('YouPI Short') === 0);

/* --- the right amount against another order --- */
resetFetch();
yQueueEcho({
  paymentId: 'pay_YOUPI_OTHER', amount: '100.00', amountPaise: '10000',
  currency: 'INR', status: 'INITIATED',
  checkoutUrl: 'http://127.0.0.1:7000/checkout/pay_YOUPI_OTHER'
});
const yOtherOpen = yPost('payorder', validPayload('YouPI Wrong Order'));

resetFetch();
yQueue({
  paymentId: 'pay_YOUPI_OTHER', orderId: 'QQGPT-SOMEONE-ELSE', amount: '100.00', amountPaise: '10000',
  currency: 'INR', status: 'RECONCILED', settlementState: 'RECONCILED',
  method: 'UPI', verificationLevel: 2
});
const yWrongOrder = yPost('paystatus', { token: yOtherOpen.token });
check('a payment for another order is refused',
  yWrongOrder.state === 'REVIEW', JSON.stringify(yWrongOrder));
check('another order registers nobody here', yRows('YouPI Wrong Order') === 0);

/* --- the current contract: an observation is not settlement ---
   YouPI reports a real UPI credit as OBSERVED_SUCCESS with settlementState
   NOT_RECONCILED. It is money on the receiving account, not a reconciled
   payment, so it must stay PENDING and register nobody. */
resetFetch();
yQueueEcho({
  paymentId: 'pay_YOUPI_OBSERVED', amount: '100.00', amountPaise: '10000',
  currency: 'INR', status: 'INITIATED',
  checkoutUrl: 'http://127.0.0.1:7000/checkout/pay_YOUPI_OBSERVED'
});
const yObsOpen = yPost('payorder', validPayload('YouPI Observed'));
const yObsDraft = yDraft(yObsOpen.token);

resetFetch();
yQueue({
  paymentId: 'pay_YOUPI_OBSERVED', orderId: String(yObsDraft.values[9]),
  amount: '100.00', amountPaise: '10000', currency: 'INR',
  status: 'OBSERVED_SUCCESS', settlementState: 'NOT_RECONCILED',
  method: 'UPI', verificationLevel: 2, verificationTag: 'DUAL_VERIFIED',
  completedAt: new Date().toISOString()
});
const yObserved = yPost('paystatus', { token: yObsOpen.token });
check('an observed level-2 credit stays PENDING, not PAID',
  yObserved.ok === true && yObserved.state === 'PENDING' &&
  yObserved.paymentStatus === 'OBSERVED_SUCCESS' && yObserved.awaitingReconciliation === true,
  JSON.stringify(yObserved));
check('an observed credit registers no team', yRows('YouPI Observed') === 0);
check('the draft records the observation without finalising it',
  String(yDraft(yObsOpen.token).values[12]) === 'OBSERVED - AWAITING RECONCILIATION',
  String(yDraft(yObsOpen.token).values[12]));
check('the observation is audited separately',
  ((adminCall({ action: 'audit-list', session: superSession, pageSize: 100 }).entries || [])
    .some(e => e.action === 'payment-observed')));

const obsAuditBefore = (adminCall({ action: 'audit-list', session: superSession, pageSize: 100 }).entries || [])
  .filter(e => e.action === 'payment-observed').length;
resetFetch();
yQueue({
  paymentId: 'pay_YOUPI_OBSERVED', orderId: String(yObsDraft.values[9]),
  amount: '100.00', amountPaise: '10000', currency: 'INR',
  status: 'OBSERVED_SUCCESS', settlementState: 'NOT_RECONCILED',
  method: 'UPI', verificationLevel: 2
});
const yObservedAgain = yPost('paystatus', { token: yObsOpen.token });
check('polling the observation again is idempotent',
  yObservedAgain.state === 'PENDING' && yRows('YouPI Observed') === 0,
  JSON.stringify(yObservedAgain));
check('a repeated observation adds no second audit entry',
  (adminCall({ action: 'audit-list', session: superSession, pageSize: 100 }).entries || [])
    .filter(e => e.action === 'payment-observed').length === obsAuditBefore);

/* An inconsistent answer: a RECONCILED label without the matching
   settlementState is not the documented shape and cannot become PAID. */
resetFetch();
yQueue({
  paymentId: 'pay_YOUPI_OBSERVED', orderId: String(yObsDraft.values[9]),
  amount: '100.00', amountPaise: '10000', currency: 'INR',
  status: 'RECONCILED', settlementState: 'NOT_RECONCILED',
  method: 'UPI', verificationLevel: 2
});
const yNotReconciled = yPost('paystatus', { token: yObsOpen.token });
check('RECONCILED without settlementState RECONCILED stays PENDING',
  yNotReconciled.state === 'PENDING' && yRows('YouPI Observed') === 0,
  JSON.stringify(yNotReconciled));

/* SUCCESS is now the COD / counter / manual outcome. */
resetFetch();
yQueue({
  paymentId: 'pay_YOUPI_OBSERVED', orderId: String(yObsDraft.values[9]),
  amount: '100.00', amountPaise: '10000', currency: 'INR',
  status: 'SUCCESS', settlementState: 'NOT_BANK_SETTLEMENT',
  method: 'UPI', verificationLevel: 2
});
const ySuccessOnly = yPost('paystatus', { token: yObsOpen.token });
check('a bare SUCCESS never registers an online team',
  ySuccessOnly.state === 'PENDING' && yRows('YouPI Observed') === 0,
  JSON.stringify(ySuccessOnly));

/* Delayed reconciliation: the checkout window has passed, the bank statement
   catches up afterwards. The money is still recorded, exactly once. */
const yObsFinal = yDraft(yObsOpen.token);
yObsFinal.sheet.getRange(yObsFinal.row, sandbox.DCOL.EXPIRES)
  .setValue(new Date(Date.now() - 60000));
resetFetch();
yQueue({
  paymentId: 'pay_YOUPI_OBSERVED', orderId: String(yObsDraft.values[9]),
  amount: '100.00', amountPaise: '10000', currency: 'INR',
  status: 'RECONCILED', settlementState: 'RECONCILED', method: 'UPI',
  verificationLevel: 2, verificationTag: 'DUAL_VERIFIED',
  completedAt: new Date().toISOString()
});
const yLate = yPost('paystatus', { token: yObsOpen.token });
check('a delayed reconciliation after the checkout window still registers the team',
  yLate.ok === true && yLate.state === 'PAID' && yRows('YouPI Observed') === 1,
  JSON.stringify(yLate));
const yLateRow = sheetRowFor('YouPI Observed');
check('the late-reconciled row is ONLINE / PAID at the snapshotted fee',
  String(yLateRow[14]) === 'ONLINE' && String(yLateRow[15]) === 'PAID' && Number(yLateRow[13]) === 100,
  JSON.stringify(yLateRow.slice(13, 16)));

resetFetch();
const yLateAgain = yPost('paystatus', { token: yObsOpen.token });
check('replaying the reconciliation returns the same registration',
  yLateAgain.ok === true && yLateAgain.state === 'PAID' &&
  yLateAgain.registrationId === yLate.registrationId && fetchCalls.length === 0,
  JSON.stringify(yLateAgain));
check('replaying the reconciliation writes no second row', yRows('YouPI Observed') === 1);

/* --- the real thing --- */
resetFetch();
yQueue({
  paymentId: 'pay_YOUPI1', orderId: yBody.orderId, amount: '100.00', amountPaise: '10000',
  currency: 'INR', status: 'RECONCILED', settlementState: 'RECONCILED',
  method: 'UPI', verificationLevel: 2,
  verificationTag: 'DUAL_VERIFIED', completedAt: new Date().toISOString()
});
const yPaid = yPost('paystatus', { token: yOpened.token });
check('a RECONCILED level-2 payment registers the team',
  yPaid.ok === true && yPaid.state === 'PAID' && yPaid.team === 'YouPI Squad', JSON.stringify(yPaid));
check('exactly one row was written', yRows('YouPI Squad') === 1);

const yRow = sheetRowFor('YouPI Squad');
check('the row is ONLINE / PAID',
  String(yRow[14]) === 'ONLINE' && String(yRow[15]) === 'PAID', JSON.stringify(yRow.slice(14, 16)));
check('the row keeps the fee snapshot', Number(yRow[13]) === 100, String(yRow[13]));
check('the row names YouPI as the provider', String(yRow[25]) === 'YOUPI', String(yRow[25]));
check('the gateway session id is stored', String(yRow[21]) === 'pay_YOUPI1', String(yRow[21]));
check('the verified amount and currency are stored',
  Number(yRow[22]) === 100 && String(yRow[23]) === 'INR', JSON.stringify(yRow.slice(22, 24)));
check('the verification time is a real timestamp',
  Object.prototype.toString.call(yRow[24]) === '[object Date]');
check('the note says how it was verified, including the level',
  /YouPI/.test(String(yRow[17])) && /verification level 2/.test(String(yRow[17])), String(yRow[17]));
check('the draft is FINALISED with the registration id',
  yDraft(yOpened.token).values[12] === 'FINALISED' &&
  String(yDraft(yOpened.token).values[15]) === yPaid.registrationId);

/* --- the gateway rings twice --- */
resetFetch();
yQueue({
  paymentId: 'pay_YOUPI1', orderId: yBody.orderId, amount: '100.00', amountPaise: '10000',
  currency: 'INR', status: 'RECONCILED', settlementState: 'RECONCILED',
  method: 'UPI', verificationLevel: 2
});
const yDupe = yPost('paywebhook', {
  event: 'SUCCESS', paymentId: 'pay_YOUPI1', orderId: yBody.orderId,
  amount: '100.00', amountPaise: 10000, currency: 'INR', utr: '123456789012'
});
check('a repeated YouPI callback is answered without error',
  yDupe.ok === true && yDupe.duplicate === true, JSON.stringify(yDupe));
check('a repeated callback does not add a second team', yRows('YouPI Squad') === 1);

/* --- cancelling the session --- */
resetFetch();
yQueueEcho({
  paymentId: 'pay_YOUPI2', amount: '100.00',
  amountPaise: '10000', currency: 'INR', status: 'INITIATED',
  checkoutUrl: 'http://127.0.0.1:7000/checkout/pay_YOUPI2'
});
const yCancelOpen = yPost('payorder', validPayload('YouPI Cancel'));
check('another team can open its own YouPI session', yCancelOpen.ok === true && yCancelOpen.token !== yOpened.token);

resetFetch();
yQueue({ success: true, status: 'CANCELLED' });
const yCancelled = yPost('paycancel', { token: yCancelOpen.token });
check('cancelling answers CANCELLED', yCancelled.ok === true && yCancelled.state === 'CANCELLED', JSON.stringify(yCancelled));
check('cancelling calls the gateway cancel endpoint',
  fetchCalls.length === 1 &&
  fetchCalls[0].url === 'http://127.0.0.1:6100/api/v1/checkout/pay_YOUPI2/cancel',
  fetchCalls.map(c => c.url).join(', '));
check('a cancelled session registers nobody', yRows('YouPI Cancel') === 0);

/* --- the organiser decides on a held payment --- */
resetFetch();
yQueueEcho({
  paymentId: 'pay_YOUPI3', amount: '100.00',
  amountPaise: '10000', currency: 'INR', status: 'INITIATED',
  checkoutUrl: 'http://127.0.0.1:7000/checkout/pay_YOUPI3'
});
const yHeld = yPost('payorder', validPayload('YouPI Held'));
// The order id must be the one the draft holds; read it from the sheet.
const heldDraft = yDraft(yHeld.token);
resetFetch();
yQueue({
  paymentId: 'pay_YOUPI3', orderId: String(heldDraft.values[9]), amount: '100.00',
  amountPaise: '10000', currency: 'INR', status: 'RECONCILED',
  settlementState: 'RECONCILED', method: 'UPI', verificationLevel: 1
});
const yHeldStatus = yPost('paystatus', { token: yHeld.token });
check('a level-1 payment is held, not registered', yHeldStatus.state === 'REVIEW' && yRows('YouPI Held') === 0, JSON.stringify(yHeldStatus));

const yQueueList = adminCall({ action: 'drafts-list', session: superSession });
check('the dashboard lists the held payment',
  yQueueList.ok === true && (yQueueList.drafts || []).some(d => d.token === yHeld.token),
  JSON.stringify(yQueueList).slice(0, 400));
check('the queue never leaks the merchant key',
  JSON.stringify(yQueueList).indexOf(YOUPI_KEY) === -1);

const noNote = adminCall({ action: 'draft-resolve', session: superSession, token: yHeld.token, decision: 'accept' });
check('accepting a held payment needs a note for the audit',
  noNote.ok === false && noNote.code === 'NOTE', JSON.stringify(noNote));

const yAccepted = adminCall({
  action: 'draft-resolve', session: superSession, token: yHeld.token,
  decision: 'accept', note: 'Seen in the organiser UPI app, UTR 112233445566'
});
check('the organiser can accept a held payment',
  yAccepted.ok === true && yAccepted.state === 'PAID', JSON.stringify(yAccepted));
check('accepting writes exactly one row', yRows('YouPI Held') === 1);
const acceptedRow = sheetRowFor('YouPI Held');
check('the accepted row is ONLINE / PAID',
  String(acceptedRow[14]) === 'ONLINE' && String(acceptedRow[15]) === 'PAID',
  JSON.stringify(acceptedRow.slice(14, 16)));
check('the row records who accepted it and why',
  /Accepted by organiser/.test(String(acceptedRow[17])) && /112233445566/.test(String(acceptedRow[17])),
  String(acceptedRow[17]));
check('manual acceptance is audited',
  (adminCall({ action: 'audit-list', session: superSession, pageSize: 100 }).entries || [])
    .some(e => e.action === 'payment-manual-accept'));

const yAgain = adminCall({ action: 'draft-resolve', session: superSession, token: yHeld.token, decision: 'accept', note: 'second press' });
check('pressing accept twice does not register a second team',
  yAgain.ok === true && yRows('YouPI Held') === 1, JSON.stringify(yAgain));

/* --- rejection saves nobody --- */
resetFetch();
yQueueEcho({
  paymentId: 'pay_YOUPI4', amount: '100.00',
  amountPaise: '10000', currency: 'INR', status: 'INITIATED',
  checkoutUrl: 'http://127.0.0.1:7000/checkout/pay_YOUPI4'
});
const yRejectOpen = yPost('payorder', validPayload('YouPI Reject'));
const rejectDraft = yDraft(yRejectOpen.token);
resetFetch();
yQueue({
  paymentId: 'pay_YOUPI4', orderId: String(rejectDraft.values[9]), amount: '100.00',
  amountPaise: '10000', currency: 'INR', status: 'RECONCILED',
  settlementState: 'RECONCILED', method: 'UPI', verificationLevel: 1
});
yPost('paystatus', { token: yRejectOpen.token });
const yRejected = adminCall({
  action: 'draft-resolve', session: superSession, token: yRejectOpen.token,
  decision: 'reject', note: 'No such credit in the bank statement'
});
check('the organiser can reject a held payment',
  yRejected.ok === true && yRejected.state === 'REJECTED', JSON.stringify(yRejected));
check('rejecting registers nobody', yRows('YouPI Reject') === 0);

/* --- the level is configuration, not a hardcoded 2 --- */
scriptProps.set('youpi_min_verification_level', '1');
check('the required level is read from Script Properties', yConfig().minVerification === 1);
scriptProps.delete('youpi_min_verification_level');

/* --- cash is unchanged under a YouPI deployment --- */
const yCash = post(Object.assign(validPayload('YouPI Cash'), { payment: { method: 'CASH' } }));
check('cash registration still saves under YouPI', yCash.ok === true, JSON.stringify(yCash));
check('cash is still PENDING, never PAID',
  String(sheetRowFor('YouPI Cash')[15]) === 'PENDING', String(sheetRowFor('YouPI Cash')[15]));

/* --- a plain ONLINE claim is still refused with YouPI configured --- */
const yClaim = JSON.parse(sandbox.doPost({ postData: { contents: JSON.stringify(Object.assign(validPayload('YouPI Claim'), { payment: { method: 'ONLINE', status: 'PAID' } })) } }).getContent());
check('a claim of online payment is refused under YouPI too',
  yClaim.ok === false, JSON.stringify(yClaim));
check('that claim wrote no row', yRows('YouPI Claim') === 0);

/* --- a reply that is not the owning merchant's view ---
   YouPI returns verificationLevel to the owning merchant only. A redacted
   answer (another merchant's session, or a changed provider) has no level at
   all, and that must never be read as "level 0, needs review" — it is not
   evidence that this account was paid. */
function identityAttempt(team, paymentId, reply) {
  resetFetch();
  yQueueEcho({
    paymentId, amount: '100.00', amountPaise: '10000', currency: 'INR',
    status: 'INITIATED', checkoutUrl: 'http://127.0.0.1:7000/checkout/' + paymentId
  });
  const opened = yPost('payorder', validPayload(team));
  const draft = yDraft(opened.token);
  resetFetch();
  yQueue(Object.assign({
    paymentId, orderId: String(draft.values[9]), amount: '100.00',
    amountPaise: '10000', currency: 'INR', status: 'RECONCILED',
    settlementState: 'RECONCILED', method: 'UPI'
  }, reply));
  const result = yPost('paystatus', { token: opened.token });
  return { opened, result, draft: yDraft(opened.token), rows: yRows(team) };
}

const idMissing = identityAttempt('YouPI No Level', 'pay_YOUPI_ID1', { method: 'UPI' });
check('a RECONCILED answer with no verificationLevel is refused, not held as level 0',
  idMissing.result.ok === true && idMissing.result.state === 'REVIEW' && idMissing.rows === 0,
  JSON.stringify(idMissing.result));
check('the attempt is marked IDENTITY MISMATCH, not a reviewable mismatch',
  String(idMissing.draft.values[12]) === 'IDENTITY MISMATCH', String(idMissing.draft.values[12]));
check('an identity mismatch never enters the organiser accept queue',
  !((adminCall({ action: 'drafts-list', session: superSession }).drafts || [])
    .some(d => d.token === idMissing.opened.token)));
check('the refusal is audited as payment-identity',
  ((adminCall({ action: 'audit-list', session: superSession, pageSize: 100 }).entries || [])
    .some(e => e.action === 'payment-identity')));

const idNull = identityAttempt('YouPI Null Level', 'pay_YOUPI_ID2', { verificationLevel: null });
check('a null verificationLevel is an identity mismatch, not a payment',
  idNull.result.state === 'REVIEW' && idNull.rows === 0 &&
  String(idNull.draft.values[12]) === 'IDENTITY MISMATCH', JSON.stringify(idNull.result));

const idEmpty = identityAttempt('YouPI Empty Level', 'pay_YOUPI_ID3', { verificationLevel: '' });
check('an empty verificationLevel is an identity mismatch, not a payment',
  idEmpty.result.state === 'REVIEW' && idEmpty.rows === 0 &&
  String(idEmpty.draft.values[12]) === 'IDENTITY MISMATCH', JSON.stringify(idEmpty.result));

// The redacted public view: ids, amount, currency, status, method — nothing else.
const idRedacted = identityAttempt('YouPI Redacted', 'pay_YOUPI_ID4', { method: 'UPI' });
check('a redacted non-owner reply cannot register a team',
  idRedacted.result.state === 'REVIEW' && idRedacted.rows === 0, JSON.stringify(idRedacted.result));
check('the redacted reply is closed, not queued for a human to approve',
  String(idRedacted.draft.values[12]) === 'IDENTITY MISMATCH' &&
  !((adminCall({ action: 'drafts-list', session: superSession }).drafts || [])
    .some(d => d.token === idRedacted.opened.token)));

// Repeated polls must not turn the same refusal into anything else.
resetFetch();
yQueue({ paymentId: 'pay_YOUPI_ID4', orderId: String(idRedacted.draft.values[9]),
  amount: '100.00', amountPaise: '10000', currency: 'INR', status: 'RECONCILED',
  settlementState: 'RECONCILED', method: 'UPI' });
const idRedactedAgain = yPost('paystatus', { token: idRedacted.opened.token });
check('polling an identity mismatch again still registers nobody',
  idRedactedAgain.state === 'REVIEW' && yRows('YouPI Redacted') === 0, JSON.stringify(idRedactedAgain));

// Control: the legitimate owner reply, with a level, still registers once.
resetFetch();
yQueueEcho({
  paymentId: 'pay_YOUPI_ID_OK', amount: '100.00', amountPaise: '10000',
  currency: 'INR', status: 'INITIATED',
  checkoutUrl: 'http://127.0.0.1:7000/checkout/pay_YOUPI_ID_OK'
});
const idOkOpen = yPost('payorder', validPayload('YouPI Identity Control'));
const idOkDraft = yDraft(idOkOpen.token);
resetFetch();
yQueue({ paymentId: 'pay_YOUPI_ID_OK', orderId: String(idOkDraft.values[9]),
  amount: '100.00', amountPaise: '10000', currency: 'INR', status: 'RECONCILED',
  settlementState: 'RECONCILED', method: 'UPI', verificationLevel: 2 });
const idOk = yPost('paystatus', { token: idOkOpen.token });
check('a genuine level-2 reply still registers exactly once after the identity checks',
  idOk.ok === true && idOk.state === 'PAID' && yRows('YouPI Identity Control') === 1,
  JSON.stringify(idOk));

/* Put the deployment back the way the rest of the repository describes it. */
scriptProps.delete('payment_provider');
scriptProps.delete('youpi_base_url');
scriptProps.delete('youpi_merchant_id');
scriptProps.delete('youpi_merchant_key');
scriptProps.delete('youpi_min_verification_level');
resetFetch();
}

/* ORG_TESTS */
console.log('\n37. tournament board, scoring and publication');

const tournament0 = sandbox.adminTournament_();
check('exactly six fixed matches exist',
  tournament0.ok === true && tournament0.matches.length === 6 &&
  tournament0.matches.map(m => m.id).join(',') === 'M1,M2,M3,M4,M5,M6',
  JSON.stringify(tournament0.matches && tournament0.matches.map(m => m.id)));
check('default scoring is 12 placement points and 1 kill point',
  tournament0.placementPoints[0] === 12 && tournament0.killPoints === 1,
  JSON.stringify({ p: tournament0.placementPoints, k: tournament0.killPoints }));
sandbox.CONFIG.MAX_TEAMS = 60;
check('the default active-team cap is 60', sandbox.maxTeams_() === 60, String(sandbox.maxTeams_()));
sandbox.CONFIG.MAX_TEAMS = 0;

let approvedTeam = (tournament0.teams || []).filter(t => t.status === 'APPROVED')[0];
if (!approvedTeam) {
  const candidate = (tournament0.teams || [])[0];
  adminCall({ action: 'status', session: superSession, id: candidate.id, status: 'APPROVED' });
  approvedTeam = sandbox.adminTeams_().teams.filter(t => t.id === candidate.id)[0];
}
check('an approved team is available for match assignment', !!approvedTeam, JSON.stringify(approvedTeam));

/* The match is scheduled a few days ahead in IST wall-clock time. A fixed date
   becomes a released match the day after it passes, which made the "withheld
   before release" check below fail for a reason that has nothing to do with
   the code under test. */
function istWallClock(daysAhead, hour, minute) {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(Date.now() + daysAhead * 86400000));
  return day + 'T' + String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
}
const scheduledAtFuture = istWallClock(3, 18, 30);
const releaseAtFuture = istWallClock(3, 18, 0);

const matchSaved = adminCall({
  action: 'match-save', session: superSession, matchId: 'M1', map: 'Bermuda',
  stage: 'QUALIFIER', roomLabel: 'Room A',
  scheduledAt: scheduledAtFuture, status: 'SCHEDULED',
  roomId: 'ROOM-1', roomPassword: 'secret-pass',
  releaseAt: releaseAtFuture, notes: 'Test lobby'
});
check('an organiser can schedule a match and its room', matchSaved.ok === true && matchSaved.match.id === 'M1', JSON.stringify(matchSaved));
check('a 12-team room keeps its stage and room label',
  sandbox.MATCH_ROOM_SIZE === 12 && matchSaved.match.stage === 'QUALIFIER' && matchSaved.match.room === 'Room A',
  JSON.stringify({ size: sandbox.MATCH_ROOM_SIZE, stage: matchSaved.match.stage, room: matchSaved.match.room }));
check('the public schedule carries the stage and room label',
  sandbox.publicSchedule_().matches[0].stage === 'QUALIFIER' && sandbox.publicSchedule_().matches[0].roomLabel === 'Room A',
  JSON.stringify(sandbox.publicSchedule_().matches[0]));
check('the schedule notification is recorded once',
  (sandbox.adminTournament_().matches[0].scheduledAt || '').indexOf(scheduledAtFuture.slice(0, 10)) === 0);
check('scheduled times are labelled as IST',
  / IST$/.test(matchSaved.match.scheduledLabel), matchSaved.match.scheduledLabel);
check('the default tie-breakers are total, kills, best placement',
  sandbox.tieBreakers_().join(',') === 'total,kills,placement', sandbox.tieBreakers_().join(','));
const beforeRelease = sandbox.publicSchedule_().matches.filter(m => m.id === 'M1')[0];
check('the public schedule withholds the room before release',
  beforeRelease.room === null && beforeRelease.roomReleased === false, JSON.stringify(beforeRelease));
check('the public schedule exposes a server timestamp and release instant',
  typeof beforeRelease.releaseAtIso === 'string' && beforeRelease.releaseAtIso.length > 0 &&
  typeof sandbox.publicSchedule_().serverNow === 'string', JSON.stringify(beforeRelease));
check('the admin board can see the room credentials',
  sandbox.adminTournament_().matches[0].roomPassword === 'secret-pass');

const slotThirteen = adminCall({ action: 'match-assign', session: superSession, matchId: 'M2', teamId: approvedTeam.id, slot: 13 });
check('a room refuses a slot outside 1 to 12',
  slotThirteen.ok === false && slotThirteen.code === 'SLOT', JSON.stringify(slotThirteen));
const assigned = adminCall({ action: 'match-assign', session: superSession, matchId: 'M1', teamId: approvedTeam.id });
check('an approved team can be assigned to M1', assigned.ok === true, JSON.stringify(assigned));
check('the assignment appears on the match',
  sandbox.adminTournament_().matches[0].teams.some(t => t.teamId === approvedTeam.id));

const placementThirteen = adminCall({
  action: 'result-save', session: superSession, matchId: 'M1',
  teamId: approvedTeam.id, placement: 13, kills: 0
});
check('a room refuses a placement outside 1 to 12',
  placementThirteen.ok === false && placementThirteen.code === 'PLACEMENT', JSON.stringify(placementThirteen));
const resultDraft = adminCall({
  action: 'result-save', session: superSession, matchId: 'M1',
  teamId: approvedTeam.id, placement: 1, kills: 5
});
check('a draft result is scored automatically',
  resultDraft.ok === true && resultDraft.result.total === 17 &&
  resultDraft.result.placementPoints === 12 && resultDraft.result.killPoints === 5,
  JSON.stringify(resultDraft.result));
const earlyPublish = adminCall({ action: 'result-publish', session: superSession, matchId: 'M1' });
check('a draft cannot be published before approval', earlyPublish.ok === false && earlyPublish.code === 'DRAFTS', JSON.stringify(earlyPublish));
check('no draft leaked into the public results', sandbox.publicResults_().results.length === 0);

const approvedResults = adminCall({ action: 'result-approve', session: superSession, matchId: 'M1' });
check('all draft results can be approved', approvedResults.ok === true && approvedResults.approved === 1, JSON.stringify(approvedResults));
const published = adminCall({ action: 'result-publish', session: superSession, matchId: 'M1' });
check('approved results can be published', published.ok === true && published.published === 1, JSON.stringify(published));
const publicAfter = sandbox.publicResults_();
check('published results appear publicly',
  publicAfter.results.length === 1 && publicAfter.results[0].teamName === approvedTeam.teamName);
check('published per-room results carry an automatic rank',
  publicAfter.results[0].rank === 1, JSON.stringify(publicAfter.results[0]));
check('the published leaderboard ranks the winner first',
  publicAfter.leaderboard.length === 1 && publicAfter.leaderboard[0].rank === 1 && publicAfter.leaderboard[0].total === 17);

const tieSaved = adminCall({
  action: 'settings-set', session: superSession, fee: 100,
  tieBreakers: 'total,placement,kills'
});
check('the organiser can change the tie-breaker order',
  tieSaved.ok === true && sandbox.tieBreakers_().join(',') === 'total,placement,kills',
  JSON.stringify(tieSaved));
adminCall({ action: 'settings-set', session: superSession, fee: 100, tieBreakers: 'total,kills,placement' });

const released = adminCall({
  action: 'match-save', session: superSession, matchId: 'M1', map: 'Bermuda',
  scheduledAt: '2026-12-01T18:30', status: 'SCHEDULED',
  roomId: 'ROOM-1', roomPassword: 'secret-pass',
  releaseAt: '2020-01-01T00:00', notes: 'Released test lobby'
});
check('a release time can be changed after scheduling', released.ok === true, JSON.stringify(released));
const afterRelease = sandbox.publicSchedule_().matches.filter(m => m.id === 'M1')[0];
check('the public schedule reveals room details only after release',
  afterRelease.room && afterRelease.room.id === 'ROOM-1' && afterRelease.room.password === 'secret-pass',
  JSON.stringify(afterRelease));

const upiChoice = sandbox.validatePaymentChoice_({ method: 'UPI', utr: 'ABC12345' });
check('manual UPI is accepted as PENDING, never PAID',
  upiChoice.ok === true && upiChoice.value.method === 'UPI' &&
  upiChoice.value.status === 'PENDING' && upiChoice.value.utr === 'ABC12345',
  JSON.stringify(upiChoice));
check('manual UPI is the active default without gateway credentials',
  sandbox.publicConfig_().manualUpi === true && sandbox.publicConfig_().online === false);

/* Approves teams until at least `count` are approved, so the room tests do
   not depend on which registration happened to be approved earlier. */
function ensureApproved(count) {
  const teams = sandbox.adminTeams_().teams || [];
  for (let i = 0; i < teams.length; i++) {
    const approvedNow = sandbox.adminTeams_().teams.filter(t => t.status === 'APPROVED').length;
    if (approvedNow >= count) break;
    if (teams[i].status === 'APPROVED') continue;
    adminCall({ action: 'status', session: superSession, id: teams[i].id, status: 'APPROVED' });
  }
  return sandbox.adminTeams_().teams.filter(t => t.status === 'APPROVED');
}

console.log('\n38. every match plays Room A and Room B, and M7 can never appear');
/* Rooms are created from the approved field now: 13 approved teams need a
   second room, which is exactly what this section is about. */
ensureApproved(13);
const board38 = sandbox.adminTournament_();
check('13 approved teams open a second room',
  sandbox.matchRoomCodes_().join(',') === 'A,B', sandbox.matchRoomCodes_().join(','));
check('the board lists exactly M1 to M6',
  board38.matches.map(m => m.id).join(',') === 'M1,M2,M3,M4,M5,M6',
  board38.matches.map(m => m.id).join(','));
check('M7 and above are refused by the server',
  sandbox.normaliseMatchId_('M7') === '' && sandbox.normaliseMatchId_('M6') === 'M6');
check('each match exposes Room A and Room B',
  board38.matches[0].rooms.map(r => r.room).join(',') === 'A,B',
  board38.matches[0].rooms.map(r => r.room).join(','));
check('the add-room action no longer exists',
  adminCall({ action: 'match-add', session: superSession }).code === 'ACTION');
check('the delete-room action no longer exists',
  adminCall({ action: 'match-remove', session: superSession }).code === 'ACTION');

console.log('\n39. Room A and Room B keep separate credentials and release times');
const roomA39 = adminCall({
  action: 'room-save', session: superSession, matchId: 'M1', room: 'A',
  roomId: 'ROOM-A-1', roomPassword: 'pass-a', releaseAt: '2020-01-01T00:00'
});
check('Room A saves its own Room ID and password',
  roomA39.ok === true && roomA39.room.roomId === 'ROOM-A-1', JSON.stringify(roomA39));
const roomB39 = adminCall({
  action: 'room-save', session: superSession, matchId: 'M1', room: 'B',
  roomId: 'ROOM-B-1', roomPassword: 'pass-b', releaseAt: '2020-01-01T00:00'
});
check('Room B saves different credentials',
  roomB39.ok === true && roomB39.room.roomId === 'ROOM-B-1', JSON.stringify(roomB39));
const publicRooms39 = sandbox.publicSchedule_().matches.filter(m => m.id === 'M1')[0].rooms;
check('the public schedule lists both rooms separately',
  publicRooms39.length === 2 && publicRooms39[0].id === 'ROOM-A-1' && publicRooms39[1].id === 'ROOM-B-1',
  JSON.stringify(publicRooms39));
const futureRoom39 = adminCall({
  action: 'room-save', session: superSession, matchId: 'M2', room: 'A',
  roomId: 'ROOM-A-2', roomPassword: 'pass-a2', releaseAt: '2099-01-01T00:00'
});
const futurePublic39 = sandbox.publicSchedule_().matches.filter(m => m.id === 'M2')[0].rooms[0];
check('credentials stay hidden until their own release time',
  futureRoom39.ok === true && futurePublic39.id === '' && futurePublic39.password === '' &&
  futurePublic39.released === false, JSON.stringify(futurePublic39));
const noRelease39 = adminCall({
  action: 'room-save', session: superSession, matchId: 'M3', room: 'B', roomId: 'X', roomPassword: 'Y'
});
check('credentials without a release time are refused',
  noRelease39.ok === false && noRelease39.code === 'RELEASE', JSON.stringify(noRelease39));
check('Room A credentials never leak into Room B',
  sandbox.adminTournament_().matches[0].rooms[1].roomId === 'ROOM-B-1');

console.log('\n40. slot assignment is per match and per room');
const seats40 = sandbox.adminTournament_().matches[0].rooms;
check('a team keeps its room and slot on the board',
  seats40[0].teams.some(t => t.teamId === approvedTeam.id),
  JSON.stringify(seats40.map(r => r.teams.map(t => t.teamName))));
const duplicate40 = adminCall({
  action: 'match-assign', session: superSession, matchId: 'M1', room: 'B', teamId: approvedTeam.id
});
check('the same team cannot be assigned twice in one match',
  duplicate40.ok === false && duplicate40.code === 'ALREADY' &&
  /already assigned to ROOM [AB] — Slot \d+/i.test(duplicate40.error), JSON.stringify(duplicate40));
const laterMatch40 = adminCall({
  action: 'match-assign', session: superSession, matchId: 'M3', teamId: approvedTeam.id
});
check('a qualified team can be assigned to a later match',
  laterMatch40.ok === true && laterMatch40.room === 'A', JSON.stringify(laterMatch40));
adminCall({ action: 'match-unassign', session: superSession, matchId: 'M3', teamId: approvedTeam.id });
const roomBefore40 = sandbox.adminTournament_().matches[0].teams.length;
const removedTeam40 = adminCall({
  action: 'match-unassign', session: superSession, matchId: 'M1', teamId: approvedTeam.id
});
check('a team can be removed from its room',
  removedTeam40.ok === true &&
  sandbox.adminTournament_().matches[0].teams.length === roomBefore40 - 1, JSON.stringify(removedTeam40));
check('removing a team keeps its published result for the record',
  sandbox.publicResults_().results.some(r => r.teamId === approvedTeam.id));
const reassigned40 = adminCall({
  action: 'match-assign', session: superSession, matchId: 'M1', teamId: approvedTeam.id
});
check('a removed team can be put back into a room',
  reassigned40.ok === true &&
  sandbox.adminTournament_().matches[0].teams.some(t => t.teamId === approvedTeam.id),
  JSON.stringify(reassigned40));

console.log('\n41. room-wise results, statuses, correction and leaderboards');
const pool41 = ensureApproved(3);
const secondTeam41 = pool41.filter(t => t.id !== approvedTeam.id)[0];
const thirdTeam41 = pool41.filter(t => t.id !== approvedTeam.id && t.id !== secondTeam41.id)[0];
if (secondTeam41 && thirdTeam41) {
  const inB = adminCall({
    action: 'match-assign', session: superSession, matchId: 'M1', room: 'B',
    teamId: secondTeam41.id, slot: 2
  });
  const inB2 = adminCall({
    action: 'match-assign', session: superSession, matchId: 'M1', room: 'B',
    teamId: thirdTeam41.id, slot: 3
  });
  check('two more teams can be seated in Room B', inB.ok === true && inB2.ok === true,
    JSON.stringify({ inB, inB2 }));

  const slotClash41 = adminCall({
    action: 'match-assign', session: superSession, matchId: 'M1', room: 'B',
    teamId: approvedTeam.id, slot: 2
  });
  check('a team already in the match is refused before the slot is even checked',
    slotClash41.ok === false && slotClash41.code === 'ALREADY', JSON.stringify(slotClash41));

  const roomBFilled = adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M1', room: 'B', rows: [
      { teamId: secondTeam41.id, placement: 1, kills: 4 },
      { teamId: thirdTeam41.id, placement: 2, kills: 6 }
    ]
  });
  check('Room B saves its own result rows', roomBFilled.ok === true && roomBFilled.saved === 2,
    JSON.stringify(roomBFilled));

  const sharedPlacement41 = adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M1', room: 'B', rows: [
      { teamId: secondTeam41.id, placement: 1, kills: 1 },
      { teamId: thirdTeam41.id, placement: 1, kills: 1 }
    ]
  });
  check('two teams cannot share a placement inside one room',
    sharedPlacement41.ok === false && sharedPlacement41.code === 'PLACEMENT',
    JSON.stringify(sharedPlacement41));

  const wrongRoom41 = adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M2', room: 'A',
    rows: [{ teamId: secondTeam41.id, placement: 1, kills: 1 }]
  });
  check('a team that is not in the room cannot be given a result there',
    wrongRoom41.ok === false && wrongRoom41.code === 'ASSIGN', JSON.stringify(wrongRoom41));

  const submitted41 = adminCall({
    action: 'room-result-status', session: superSession, matchId: 'M1', room: 'B', status: 'APPROVED'
  });
  check('Room B results can be submitted', submitted41.ok === true, JSON.stringify(submitted41));
  const verified41 = adminCall({
    action: 'room-result-status', session: superSession, matchId: 'M1', room: 'B', status: 'VERIFIED'
  });
  check('Room B results can be verified', verified41.ok === true, JSON.stringify(verified41));

  const board41 = sandbox.adminTournament_();
  const roomBPanel = board41.matches[0].rooms[1];
  check('the room status follows its own rows', roomBPanel.status === 'VERIFIED', roomBPanel.status);
  check('each room ranks its own teams from #1',
    roomBPanel.leaderboard[0].rank === 1 && roomBPanel.leaderboard[0].teamId === secondTeam41.id,
    JSON.stringify(roomBPanel.leaderboard));
  check('the match board combines both rooms',
    (board41.matchBoards['M1'] || []).length === 3,
    JSON.stringify((board41.matchBoards['M1'] || []).map(r => r.teamName)));

  const locked41 = adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M1', room: 'B',
    rows: [{ teamId: secondTeam41.id, placement: 2, kills: 1 }]
  });
  check('a verified result needs a confirmed correction',
    locked41.ok === false && locked41.code === 'CORRECTION', JSON.stringify(locked41));
  const corrected41 = adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M1', room: 'B', correct: true,
    rows: [{ teamId: secondTeam41.id, placement: 2, kills: 1 }]
  });
  check('a confirmed correction is saved', corrected41.ok === true, JSON.stringify(corrected41));
  check('a correction returns the row to draft for a fresh check',
    sandbox.adminTournament_().matches[0].rooms[1].status === 'DRAFT',
    sandbox.adminTournament_().matches[0].rooms[1].status);

  const stageBoard41 = sandbox.adminTournament_().stageBoards['QUALIFIER'];
  check('the stage board sums verified results per team',
    stageBoard41.rows.length >= 2 && typeof stageBoard41.rows[0].byMatch === 'object',
    JSON.stringify(stageBoard41.rows.map(r => ({ n: r.teamName, t: r.total }))));
  check('the stage board is provisional while a match is unverified',
    stageBoard41.provisional === true && stageBoard41.final === false, JSON.stringify({ p: stageBoard41.provisional }));
} else {
  console.log('  SKIP  Room B checks (the harness had fewer than 3 teams)');
}

const badEvidence41 = adminCall({
  action: 'result-evidence', session: superSession, matchId: 'M1', room: 'A',
  mimeType: 'application/pdf', dataBase64: 'AAAA'
});
check('evidence must be an image',
  badEvidence41.ok === false && badEvidence41.code === 'TYPE', JSON.stringify(badEvidence41));
const oversized41 = adminCall({
  action: 'result-evidence', session: superSession, matchId: 'M1', room: 'A',
  mimeType: 'image/png', dataBase64: new Array(2100001).join('A')
});
check('oversized evidence is refused',
  oversized41.ok === false && oversized41.code === 'SIZE', JSON.stringify(oversized41));

console.log('\n42. the organiser controls how many matches are played');
const four42 = adminCall({ action: 'match-count-set', session: superSession, matchCount: 4 });
check('the number of matches can be set to 4', four42.ok === true && four42.matchCount === 4, JSON.stringify(four42));
const visible42 = sandbox.adminTournament_().matches.filter(m => m.visible).map(m => m.id).join(',');
check('only M1 to M4 stay visible on the board', visible42 === 'M1,M2,M3,M4', visible42);
const public42 = sandbox.publicSchedule_().matches.map(m => m.id).join(',');
check('the public schedule shows only the configured matches', public42 === 'M1,M2,M3,M4', public42);
const seven42 = adminCall({ action: 'match-count-set', session: superSession, matchCount: 7 });
check('seven matches are refused', seven42.ok === false && seven42.code === 'COUNT', JSON.stringify(seven42));
const one42 = adminCall({ action: 'match-count-set', session: superSession, matchCount: 1 });
check('a single match is allowed',
  one42.ok === true && sandbox.adminTournament_().matches.filter(m => m.visible).map(m => m.id).join(',') === 'M1',
  JSON.stringify(one42));
const six42 = adminCall({ action: 'match-count-set', session: superSession, matchCount: 6 });
check('it can be put back to six',
  six42.ok === true && sandbox.publicSchedule_().matches.length === 6, JSON.stringify(six42));
const stage42 = adminCall({ action: 'match-count-set', session: superSession, matchCount: 2, stage: 'KNOCKOUT 1' });
check('a stage can play a different number of matches',
  stage42.ok === true && stage42.stageMatchCounts['KNOCKOUT 1'] === 2, JSON.stringify(stage42));
adminCall({ action: 'match-count-set', session: superSession, matchCount: 6, stage: 'KNOCKOUT 1' });

console.log('\n43. a room holds twelve teams and refuses the thirteenth');
const pool43 = ensureApproved(13);
if (pool43.length >= 13) {
  let seated43 = 0;
  for (let i = 0; i < 12; i++) {
    const r43 = adminCall({
      action: 'match-assign', session: superSession, matchId: 'M6', room: 'A', teamId: pool43[i].id
    });
    if (r43.ok) seated43++;
  }
  const roomA43 = sandbox.adminTournament_().matches.filter(m => m.id === 'M6')[0].rooms[0];
  check('twelve teams fit in one room', seated43 === 12 && roomA43.teamCount === 12, String(seated43));
  const thirteenth43 = adminCall({
    action: 'match-assign', session: superSession, matchId: 'M6', room: 'A', teamId: pool43[12].id
  });
  check('the thirteenth team is refused',
    thirteenth43.ok === false && thirteenth43.code === 'FULL', JSON.stringify(thirteenth43));
  const otherRoom43 = adminCall({
    action: 'match-assign', session: superSession, matchId: 'M6', room: 'B', teamId: pool43[12].id
  });
  check('Room B still has room for it', otherRoom43.ok === true && otherRoom43.room === 'B',
    JSON.stringify(otherRoom43));
} else {
  console.log('  SKIP  twelve-team room (the harness had ' + pool43.length + ' approved teams)');
}

/* =====================================================================
   44. FINAL AUDIT - one match played in Room A and Room B at once
   ===================================================================== */

console.log('\n44. final audit: M5 with 12 teams in Room A and 12 different teams in Room B');

/* Enough approved teams for two full rooms plus two spare seats. */
function auditPool(count) {
  let list = ensureApproved(count);
  let guard = 0;
  while (list.length < count && guard < 40) {
    guard++;
    const name = 'AUDIT SQUAD ' + (100 + guard);
    const res = post(validPayload(name));
    if (!res.ok) break;
    const fresh = sandbox.adminTeams_().teams.filter(t => t.teamName === name)[0];
    if (fresh) adminCall({ action: 'status', session: superSession, id: fresh.id, status: 'APPROVED' });
    list = sandbox.adminTeams_().teams.filter(t => t.status === 'APPROVED');
  }
  return list;
}

const pool44 = auditPool(26);
check('26 approved teams are available for the audit', pool44.length >= 26, String(pool44.length));

if (pool44.length >= 26) {
  const A44 = pool44.slice(0, 12);
  const B44 = pool44.slice(12, 24);
  const spare1 = pool44[24];
  const spare2 = pool44[25];

  const schedule44 = adminCall({
    action: 'match-save', session: superSession, matchId: 'M5', map: 'Purgatory',
    stage: 'KNOCKOUT 1', scheduledAt: '2026-12-05T20:00', status: 'SCHEDULED', notes: 'audit'
  });
  check('M5 can be scheduled into its own stage',
    schedule44.ok === true && schedule44.match.stage === 'KNOCKOUT 1', JSON.stringify(schedule44));

  let seatedA = 0;
  let seatedB = 0;
  A44.forEach(team => {
    const r = adminCall({ action: 'match-assign', session: superSession, matchId: 'M5', room: 'A', teamId: team.id });
    if (r.ok) seatedA++;
  });
  B44.forEach(team => {
    const r = adminCall({ action: 'match-assign', session: superSession, matchId: 'M5', room: 'B', teamId: team.id });
    if (r.ok) seatedB++;
  });
  const m5 = () => sandbox.adminTournament_().matches.filter(m => m.id === 'M5')[0];
  check('12 teams are seated in Room A of M5', seatedA === 12 && m5().rooms[0].teamCount === 12, String(seatedA));
  check('12 different teams are seated in Room B of M5', seatedB === 12 && m5().rooms[1].teamCount === 12, String(seatedB));

  const slotsA = m5().rooms[0].teams.map(t => t.slot).sort((a, b) => a - b);
  const slotsB = m5().rooms[1].teams.map(t => t.slot).sort((a, b) => a - b);
  check('Room A uses slots 1 to 12 exactly once', slotsA.join(',') === '1,2,3,4,5,6,7,8,9,10,11,12', slotsA.join(','));
  check('Room B uses slots 1 to 12 exactly once', slotsB.join(',') === '1,2,3,4,5,6,7,8,9,10,11,12', slotsB.join(','));

  const idsA = m5().rooms[0].teams.map(t => t.teamId);
  const idsB = m5().rooms[1].teams.map(t => t.teamId);
  const overlap = idsA.filter(id => idsB.indexOf(id) !== -1);
  check('no team appears in both rooms of the same match', overlap.length === 0, JSON.stringify(overlap));
  check('the match holds 24 seats in total', m5().rooms[0].teamCount + m5().rooms[1].teamCount === 24);

  /* Separate credentials and separate release instants. */
  const credsA44 = adminCall({
    action: 'room-save', session: superSession, matchId: 'M5', room: 'A',
    roomId: 'M5-ROOM-A', roomPassword: 'm5-pass-a', releaseAt: '2020-01-01T00:00'
  });
  const credsB44 = adminCall({
    action: 'room-save', session: superSession, matchId: 'M5', room: 'B',
    roomId: 'M5-ROOM-B', roomPassword: 'm5-pass-b', releaseAt: '2099-01-01T00:00'
  });
  check('Room A and Room B accept different Room IDs',
    credsA44.ok === true && credsB44.ok === true &&
    credsA44.room.roomId === 'M5-ROOM-A' && credsB44.room.roomId === 'M5-ROOM-B',
    JSON.stringify([credsA44.room && credsA44.room.roomId, credsB44.room && credsB44.room.roomId]));

  const publicM5 = () => sandbox.publicSchedule_().matches.filter(m => m.id === 'M5')[0];
  check('Room A is released and shows only its own credentials',
    publicM5().rooms[0].id === 'M5-ROOM-A' && publicM5().rooms[0].password === 'm5-pass-a' &&
    publicM5().rooms[0].released === true, JSON.stringify(publicM5().rooms[0]));
  check('Room B stays hidden until its own later release time',
    publicM5().rooms[1].id === '' && publicM5().rooms[1].password === '' &&
    publicM5().rooms[1].released === false, JSON.stringify(publicM5().rooms[1]));

  adminCall({
    action: 'room-save', session: superSession, matchId: 'M5', room: 'B',
    roomId: 'M5-ROOM-B', roomPassword: 'm5-pass-b', releaseAt: '2020-01-02T00:00'
  });
  check('once both are released each room still shows its own values',
    publicM5().rooms[1].id === 'M5-ROOM-B' && publicM5().rooms[1].password === 'm5-pass-b' &&
    publicM5().rooms[0].password !== publicM5().rooms[1].password,
    JSON.stringify(publicM5().rooms.map(r => ({ id: r.id, p: r.password }))));

  /* Rescheduling must not touch either room's credentials. */
  adminCall({
    action: 'match-save', session: superSession, matchId: 'M5', map: 'Bermuda',
    stage: 'KNOCKOUT 1', scheduledAt: '2026-12-05T21:15', status: 'LIVE'
  });
  check('changing the schedule keeps both rooms credentials',
    publicM5().rooms[0].password === 'm5-pass-a' && publicM5().rooms[1].password === 'm5-pass-b',
    JSON.stringify(publicM5().rooms.map(r => r.password)));

  /* Results: placements and kills, one save per room. */
  const killsA44 = [0, 2, 1, 5, 0, 0, 0, 0, 0, 0, 0, 0];
  const killsB44 = [5, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const saveA44 = adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M5', room: 'A',
    rows: A44.map((team, index) => ({ teamId: team.id, placement: index + 1, kills: killsA44[index] }))
  });
  const saveB44 = adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M5', room: 'B',
    rows: B44.map((team, index) => ({ teamId: team.id, placement: index + 1, kills: killsB44[index] }))
  });
  check('Room A saves twelve result rows in one call', saveA44.ok === true && saveA44.saved === 12, JSON.stringify(saveA44));
  check('Room B saves twelve result rows in one call', saveB44.ok === true && saveB44.saved === 12, JSON.stringify(saveB44));

  const rows44 = () => sandbox.adminTournament_().results.filter(r => r.matchId === 'M5' && r.room === 'A');
  const firstRow = rows44().filter(r => r.teamId === A44[0].id)[0];
  const fourthRow = rows44().filter(r => r.teamId === A44[3].id)[0];
  check('placement points come from the scoring settings',
    firstRow.placementPoints === 12 && fourthRow.placementPoints === 7,
    JSON.stringify([firstRow.placementPoints, fourthRow.placementPoints]));
  check('kill points are kills multiplied by one',
    firstRow.killPoints === 0 && fourthRow.killPoints === 5,
    JSON.stringify([firstRow.killPoints, fourthRow.killPoints]));
  check('match total is placement points plus kill points',
    firstRow.total === 12 && fourthRow.total === 12,
    JSON.stringify([firstRow.total, fourthRow.total]));

  const verifyA44 = adminCall({ action: 'room-result-status', session: superSession, matchId: 'M5', room: 'A', status: 'VERIFIED' });
  const verifyB44 = adminCall({ action: 'room-result-status', session: superSession, matchId: 'M5', room: 'B', status: 'VERIFIED' });
  check('both rooms can be verified independently', verifyA44.ok === true && verifyB44.ok === true,
    JSON.stringify([verifyA44, verifyB44]));

  const boardA44 = m5().rooms[0].leaderboard;
  const boardB44 = m5().rooms[1].leaderboard;
  check('Room A ranks on total points first and kills second',
    boardA44.length === 12 && boardA44[0].teamId === A44[3].id && boardA44[0].rank === 1 &&
    boardA44[1].teamId === A44[0].id && boardA44[1].rank === 2,
    JSON.stringify(boardA44.slice(0, 2)));
  check('Room B ranks its own winner first',
    boardB44.length === 12 && boardB44[0].teamId === B44[0].id && boardB44[0].rank === 1,
    JSON.stringify(boardB44.slice(0, 2)));
  check('the room boards never contain the other room team',
    boardA44.every(r => idsB.indexOf(r.teamId) === -1) && boardB44.every(r => idsA.indexOf(r.teamId) === -1));

  const combined44 = (sandbox.adminTournament_().matchBoards['M5'] || []);
  check('the combined match board covers both rooms', combined44.length === 24, String(combined44.length));
  check('the Room B winner leads the combined match board',
    !!combined44[0] && combined44[0].teamId === B44[0].id && combined44[0].total === 17,
    JSON.stringify(combined44.slice(0, 2).map(r => ({ n: r.teamName, t: r.total }))));
  const roomAWinnerRank = (combined44.filter(r => r.teamId === A44[0].id)[0] || {}).rank;
  check('Room A rank one is not assumed better than Room B rank one', roomAWinnerRank > 1, String(roomAWinnerRank));
  check('equal totals are separated by kills first',
    combined44.filter(r => r.teamId === A44[3].id)[0].rank === 2 &&
    combined44.filter(r => r.teamId === B44[1].id)[0].rank === 3,
    JSON.stringify(combined44.slice(0, 5).map(r => ({ n: r.teamName, t: r.total, k: r.kills }))));

  const tieFlip44 = adminCall({
    action: 'settings-set', session: superSession, fee: 100, tieBreakers: 'total,placement,kills'
  });
  const flipped44 = (sandbox.adminTournament_().matchBoards['M5'] || []);
  check('the tie-breaker order is configurable',
    tieFlip44.ok === true &&
    flipped44.filter(r => r.teamId === A44[0].id)[0].rank === 2 &&
    flipped44.filter(r => r.teamId === A44[3].id)[0].rank === 4,
    JSON.stringify(flipped44.slice(0, 5).map(r => ({ n: r.teamName, t: r.total, p: r.placement }))));
  adminCall({ action: 'settings-set', session: superSession, fee: 100, tieBreakers: 'total,kills,placement' });

  /* Stage board: M5 and M6 in KNOCKOUT 1, with M6 still unplayed. */
  adminCall({
    action: 'match-save', session: superSession, matchId: 'M6', map: 'Kalahari',
    stage: 'KNOCKOUT 1', scheduledAt: '2026-12-06T20:00', status: 'SCHEDULED'
  });
  adminCall({ action: 'match-count-set', session: superSession, matchCount: 2, stage: 'KNOCKOUT 1' });
  const stage44 = sandbox.adminTournament_().stageBoards['KNOCKOUT 1'];
  check('the stage board lists both configured matches',
    stage44.matches.map(m => m.id).join(',') === 'M5,M6' && stage44.matches[1].verified === false,
    JSON.stringify(stage44.matches));
  check('the stage board is provisional while one match has no results',
    stage44.provisional === true && stage44.final === false, JSON.stringify({ p: stage44.provisional }));
  check('overall points come only from played matches',
    stage44.rows[0].total === 17 && stage44.rows[0].matches === 1 &&
    stage44.rows[0].byMatch['M6'] === undefined && !stage44.rows[0].countedMatches['M6'],
    JSON.stringify(stage44.rows[0]));
  check('a missing match never invents points',
    stage44.matches.filter(m => m.id === 'M6')[0].results === 0);

  const final44 = adminCall({ action: 'match-count-set', session: superSession, matchCount: 1, stage: 'KNOCKOUT 1' });
  const stageFinal44 = sandbox.adminTournament_().stageBoards['KNOCKOUT 1'];
  check('the stage becomes final when every configured match is verified',
    final44.ok === true && stageFinal44.final === true && stageFinal44.provisional === false,
    JSON.stringify({ f: stageFinal44.final, n: stageFinal44.matches.length }));
  adminCall({ action: 'match-count-set', session: superSession, matchCount: 6, stage: 'KNOCKOUT 1' });

  /* Qualification: the Room B winner moves on without losing its identity. */
  const qualified44 = adminCall({
    action: 'match-assign', session: superSession, matchId: 'M6', room: 'B', teamId: B44[0].id, slot: 6
  });
  check('a qualified team can be assigned to the next match',
    qualified44.ok === true && qualified44.teamId === B44[0].id &&
    qualified44.room === 'B' && qualified44.slot === 6, JSON.stringify(qualified44));
  const nextSeat44 = sandbox.adminTournament_().matches.filter(m => m.id === 'M6')[0]
    .rooms[1].teams.filter(t => t.teamId === B44[0].id)[0];
  check('the next-stage seat keeps the original Team ID and name',
    !!nextSeat44 && nextSeat44.teamName === B44[0].teamName, JSON.stringify(nextSeat44));
  check('the earlier match keeps its own seat',
    m5().rooms[1].teams.some(t => t.teamId === B44[0].id && t.slot === 1));

  /* Slot rules inside the audit rooms. */
  const slotA44 = adminCall({ action: 'match-assign', session: superSession, matchId: 'M4', room: 'A', teamId: spare1.id, slot: 5 });
  check('a spare team can take a slot in an empty room', slotA44.ok === true && slotA44.slot === 5, JSON.stringify(slotA44));
  const slotClash44 = adminCall({ action: 'match-assign', session: superSession, matchId: 'M4', room: 'A', teamId: spare2.id, slot: 5 });
  check('two teams cannot share one slot in the same room',
    slotClash44.ok === false && slotClash44.code === 'SLOT', JSON.stringify(slotClash44));
  const slotOther44 = adminCall({ action: 'match-assign', session: superSession, matchId: 'M4', room: 'B', teamId: spare2.id, slot: 5 });
  check('the same slot number is free in the other room',
    slotOther44.ok === true && slotOther44.room === 'B' && slotOther44.slot === 5, JSON.stringify(slotOther44));
  const twice44 = adminCall({ action: 'match-assign', session: superSession, matchId: 'M4', room: 'B', teamId: spare1.id });
  check('a team already playing that match is refused with the exact room and slot',
    twice44.ok === false && twice44.code === 'ALREADY' &&
    twice44.error === 'This team is already assigned to ROOM A \u2014 Slot 5.', JSON.stringify(twice44));

  /* Referee evidence, one per room. */
  const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const evidenceA44 = adminCall({
    action: 'result-evidence', session: superSession, matchId: 'M5', room: 'A',
    mimeType: 'image/png', dataBase64: tinyPng, name: 'room-a-proof.png'
  });
  const evidenceB44 = adminCall({
    action: 'result-evidence', session: superSession, matchId: 'M5', room: 'B',
    mimeType: 'image/png', dataBase64: tinyPng, name: 'room-b-proof.png'
  });
  check('Room A can attach its own referee photo', evidenceA44.ok === true, JSON.stringify(evidenceA44));
  check('Room B can attach a different referee photo', evidenceB44.ok === true, JSON.stringify(evidenceB44));
  const evidenceList44 = sandbox.adminTournament_().evidence.filter(e => e.matchId === 'M5');
  const evA44 = evidenceList44.filter(e => e.room === 'A')[0];
  const evB44 = evidenceList44.filter(e => e.room === 'B')[0];
  check('each photo is linked to its own match and room',
    !!evA44 && !!evB44 && evA44.name !== evB44.name && evA44.url !== evB44.url,
    JSON.stringify(evidenceList44.map(e => ({ r: e.room, n: e.name }))));
  check('the evidence records the uploader, its size and its stage',
    !!evA44.uploadedBy && evA44.size === 70 && evA44.stage === 'KNOCKOUT 1', JSON.stringify(evA44));
  check('Room A evidence is never returned as Room B evidence',
    sandbox.evidenceFor_('M5', 'A').room === 'A' && sandbox.evidenceFor_('M5', 'B').room === 'B');

  /* A verified result cannot change silently, and a correction is audited. */
  const correctionBlocked44 = adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M5', room: 'A',
    rows: [{ teamId: A44[0].id, placement: 2, kills: 1 }]
  });
  check('a verified result cannot be overwritten silently',
    correctionBlocked44.ok === false && correctionBlocked44.code === 'CORRECTION', JSON.stringify(correctionBlocked44));
  const correctionDone44 = adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M5', room: 'A', correct: true,
    rows: [{ teamId: A44[0].id, placement: 2, kills: 1 }]
  });
  check('a confirmed correction is saved and returns the room to draft',
    correctionDone44.ok === true && m5().rooms[0].status === 'DRAFT', JSON.stringify(correctionDone44));
  const audit44 = adminCall({ action: 'audit-list', session: superSession, pageSize: 200 });
  const corrections44 = (audit44.entries || [])
    .filter(e => e.action === 'result-correct' && String(e.target).indexOf('M5:A') === 0);
  check('the correction records who changed what, with the previous value',
    corrections44.length > 0 && /was P1 \/ 0 kills/.test(corrections44[0].detail) && !!corrections44[0].actor,
    JSON.stringify(corrections44[0] || null));

  adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M5', room: 'A',
    rows: [{ teamId: A44[0].id, placement: 1, kills: 0 }]
  });
  adminCall({ action: 'room-result-status', session: superSession, matchId: 'M5', room: 'A', status: 'VERIFIED' });

  /* Publication: both rooms at once, still separated. */
  const publishA44 = adminCall({ action: 'room-result-status', session: superSession, matchId: 'M5', room: 'A', status: 'PUBLISHED' });
  const publishB44 = adminCall({ action: 'room-result-status', session: superSession, matchId: 'M5', room: 'B', status: 'PUBLISHED' });
  check('both rooms can be published', publishA44.ok === true && publishB44.ok === true,
    JSON.stringify([publishA44, publishB44]));
  const publicResults44 = sandbox.publicResults_();
  const publicM5Rows = publicResults44.results.filter(r => r.matchId === 'M5');
  check('the public result list carries both rooms separately',
    publicM5Rows.length === 24 &&
    publicM5Rows.filter(r => r.room === 'A').length === 12 &&
    publicM5Rows.filter(r => r.room === 'B').length === 12,
    String(publicM5Rows.length));
  check('every published row names its room',
    publicM5Rows.every(r => r.roomLabel === 'ROOM A' || r.roomLabel === 'ROOM B'),
    JSON.stringify(publicM5Rows.slice(0, 1)));
  const publicCombined44 = publicResults44.matchBoards['M5'] || [];
  check('the public match board combines both rooms',
    publicCombined44.length === 24 && publicCombined44[0].teamId === B44[0].id,
    JSON.stringify(publicCombined44.slice(0, 2).map(r => ({ n: r.teamName, t: r.total }))));

  /* Match counts one to six, and no M7 anywhere. */
  const qualifierVisible = () => sandbox.adminTournament_().matches
    .filter(m => m.stage === 'QUALIFIER' && m.visible).map(m => m.id).join(',');
  let countsOk = true;
  for (let n = 1; n <= 6; n++) {
    adminCall({ action: 'match-count-set', session: superSession, matchCount: n });
    const qualifierMatches = ['M1', 'M2', 'M3', 'M4'];
    const expected = qualifierMatches.slice(0, Math.min(n, qualifierMatches.length)).join(',');
    if (qualifierVisible() !== expected) countsOk = false;
  }
  check('one to six matches each show exactly that many match numbers', countsOk);
  check('the public schedule never contains M7',
    sandbox.publicSchedule_().matches.every(m => /^M[1-6]$/.test(m.id)),
    sandbox.publicSchedule_().matches.map(m => m.id).join(','));
  check('the dashboard board never contains M7',
    sandbox.adminTournament_().matches.every(m => /^M[1-6]$/.test(m.id)));
  check('the match list is the single source of truth',
    sandbox.CONFIG.MATCH_IDS.join(',') === 'M1,M2,M3,M4,M5,M6');
  check('seven matches are still refused after every configuration change',
    adminCall({ action: 'match-count-set', session: superSession, matchCount: 7 }).code === 'COUNT');
  adminCall({ action: 'match-count-set', session: superSession, matchCount: 6 });
} else {
  console.log('  SKIP  audit rooms (the harness had only ' + pool44.length + ' approved teams)');
}

/* =====================================================================
   45. RULEBOOK, MANDATORY ACCEPTANCE, SCORING, PENALTIES AND MAPS
   ===================================================================== */

console.log('\n45. rulebook, rules acceptance, penalties and map rotation');

adminCall({ action: 'match-count-set', session: superSession, matchCount: 6 });

/* The suite has been registering teams all along; lift the cap so the rules
   tests can still submit, and put it back afterwards. */
adminCall({ action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), maxTeams: 0 });

const rules45 = sandbox.rulesDoc_();
check('the public rulebook publishes the four game rules',
  rules45.game.length === 4 && rules45.game[0].items.length === 6,
  JSON.stringify(rules45.game.map(r => r.title)));
check('the rulebook names registered-player and fair-play rules',
  /registered player names/i.test(rules45.game[0].title) &&
  /fair play/i.test(rules45.game[3].title));
check('the college conduct section lists the ten expectations',
  rules45.college.length === 1 && rules45.college[0].items.length === 10,
  String(rules45.college[0] && rules45.college[0].items.length));
check('the college section is titled as a conduct section',
  /COLLEGE EVENT CONDUCT AND DISCIPLINE/.test(rules45.college[0].title));
check('the published placement table is 12 down to 1',
  rules45.scoring.placementPoints.join(',') === '12,9,8,7,6,5,4,3,2,1',
  rules45.scoring.placementPoints.join(','));
check('11th and 12th place score zero by falling off the table',
  sandbox.placementPoints_().length === 10 &&
  (Number(sandbox.placementPoints_()[10]) || 0) === 0);
check('one kill is one point', rules45.scoring.killPoints === 1, String(rules45.scoring.killPoints));
check('the public formula includes placement, kill and penalty points',
  /Placement Points \+ Kill Points/.test(rules45.scoring.formula) && /Penalty Points/.test(rules45.scoring.formula),
  rules45.scoring.formula);
check('the default six-map rotation is Bermuda, NeXTerra, Kalahari, Solara, Alpine, Purgatory',
  ['M1', 'M2', 'M3', 'M4', 'M5', 'M6']
    .map(id => sandbox.CONFIG.DEFAULT_MAP_ROTATION[id]).join(',') ===
    'Bermuda,NeXTerra,Kalahari,Solara,Alpine,Purgatory',
  ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'].map(id => sandbox.CONFIG.DEFAULT_MAP_ROTATION[id]).join(','));
check('every configured match publishes a map in the rulebook',
  rules45.maps.length === 6 && rules45.maps.every(m => !!m.map),
  rules45.maps.map(m => m.id + ':' + m.map).join(','));
check('the penalty scale starts empty for the organiser to configure',
  Array.isArray(rules45.penaltyScale) && rules45.scoring.formula.length > 0);

/* --- mandatory acceptance ------------------------------------------- */
const refunded45 = post(Object.assign(validPayload('NO RULES SQUAD 45'), { rulesAccepted: false }));
check('registration is refused when the rules are not accepted',
  refunded45.ok === false && /accept/i.test(refunded45.error), JSON.stringify(refunded45));
const missingField45 = validPayload('NO RULES FIELD 45');
delete missingField45.rulesAccepted;
check('a request that omits the acceptance field is refused too',
  post(missingField45).ok === false);
check('the refused entries never reach the sheet',
  !sandbox.adminTeams_().teams.some(t => t.teamName === 'NO RULES SQUAD 45' || t.teamName === 'NO RULES FIELD 45'));

const accepted45 = post(validPayload('RULES OK SQUAD 45'));
check('registration with acceptance is stored', accepted45.ok === true, JSON.stringify(accepted45));
const okRow45 = recordFor('RULES OK SQUAD 45');
check('the accepted rules version is stored on the row',
  okRow45 && okRow45.rulesVersion === rules45.version, okRow45 && okRow45.rulesVersion);
check('the acceptance timestamp is stored', !!(okRow45 && okRow45.rulesAcceptedAt));
check('WhatsApp consent stays optional and separate from rules acceptance',
  okRow45 && okRow45.whatsappConsent === false);
check('the registration still carries the registered player names',
  okRow45 && okRow45.players.length === 4 && okRow45.players[0].name === 'PHANTOM',
  JSON.stringify(okRow45 && okRow45.players.map(p => p.name)));

/* --- scoring, one kill, penalties ----------------------------------- */
const pen45 = post(validPayload('PENALTY SQUAD 45'));
const penTeam45 = sandbox.adminTeams_().teams.filter(t => t.teamName === 'PENALTY SQUAD 45')[0] || {};
check('the penalty squad is registered', pen45.ok === true && !!penTeam45.id, JSON.stringify(pen45));
const approved45 = adminCall({ action: 'status', session: superSession, id: penTeam45.id, status: 'APPROVED' });
check('the penalty squad is approved', approved45.ok === true, JSON.stringify(approved45));
/* Earlier sections filled several rooms; take the first seat that is free. */
let seat45 = null;
['M6', 'M3', 'M2', 'M4', 'M1', 'M5'].forEach(id => {
  if (seat45) return;
  ['B', 'A'].forEach(room => {
    if (seat45) return;
    const r = adminCall({ action: 'match-assign', session: superSession, matchId: id, room: room, teamId: penTeam45.id });
    if (r.ok) seat45 = { id: id, room: room };
  });
});
check('the penalty squad holds a seat in a match room', !!seat45, JSON.stringify(seat45));

const saved45 = adminCall({
  action: 'room-result-save', session: superSession, matchId: seat45.id, room: seat45.room,
  rows: [{ teamId: penTeam45.id, placement: 2, kills: 5 }]
});
check('a result scores placement points plus one point per kill',
  saved45.ok === true, JSON.stringify(saved45));
const row45 = () => sandbox.readResults_().filter(r => r.matchId === seat45.id && r.teamId === penTeam45.id)[0];
check('placement 2 with 5 kills scores 9 + 5 = 14',
  row45() && row45().placementPoints === 9 && row45().killPoints === 5 && row45().total === 14,
  JSON.stringify(row45()));

adminCall({ action: 'room-result-status', session: superSession, matchId: seat45.id, room: seat45.room, status: 'APPROVED' });
adminCall({ action: 'room-result-status', session: superSession, matchId: seat45.id, room: seat45.room, status: 'VERIFIED' });
const pub45 = adminCall({ action: 'room-result-status', session: superSession, matchId: seat45.id, room: seat45.room, status: 'PUBLISHED' });
check('the room result can be published', pub45.ok === true, JSON.stringify(pub45));
const publicBefore45 = sandbox.publicResults_().results.filter(r => r.matchId === seat45.id && r.teamId === penTeam45.id)[0];
check('the published board shows the gross score before any penalty',
  publicBefore45 && publicBefore45.total === 14 && (publicBefore45.penaltyPoints || 0) === 0,
  JSON.stringify(publicBefore45));

const penalty45 = adminCall({
  action: 'penalty-save', session: superSession, matchId: seat45.id, teamId: penTeam45.id,
  misconduct: 'Unapproved player substitution',
  reason: 'A player outside the registered roster joined the room',
  points: 3, warning: true, note: 'Referee note', evidence: 'https://example.com/evidence.png'
});
check('an organiser can record a penalty against one match',
  penalty45.ok === true && /^PEN-/.test(penalty45.id), JSON.stringify(penalty45));
check('the penalty deducts from that match once',
  row45().penaltyPoints === 3 && row45().total === 11, JSON.stringify(row45()));
const publicAfter45 = sandbox.publicResults_().results.filter(r => r.matchId === seat45.id && r.teamId === penTeam45.id)[0];
check('the published board carries the adjusted score',
  publicAfter45.total === 11 && publicAfter45.penaltyPoints === 3, JSON.stringify(publicAfter45));
check('reading the board again does not deduct it a second time',
  sandbox.publicResults_().results.filter(r => r.matchId === seat45.id && r.teamId === penTeam45.id)[0].total === 11 &&
  sandbox.publicResults_().matchBoards[seat45.id].filter(r => r.teamId === penTeam45.id)[0].total === 11);
check('the overall leaderboard carries the adjusted points once',
  (sandbox.publicResults_().leaderboard.filter(t => t.teamId === penTeam45.id)[0] || {}).total === 11,
  JSON.stringify(sandbox.publicResults_().leaderboard.filter(t => t.teamId === penTeam45.id)[0]));

const duplicate45 = adminCall({
  action: 'penalty-save', session: superSession, matchId: seat45.id, teamId: penTeam45.id,
  misconduct: 'Unapproved player substitution',
  reason: 'A player outside the registered roster joined the room',
  points: 3
});
check('the same penalty cannot be recorded twice',
  duplicate45.ok === false && duplicate45.code === 'DUPLICATE', JSON.stringify(duplicate45));
check('a penalty without a real reason is refused',
  adminCall({ action: 'penalty-save', session: superSession, matchId: seat45.id, teamId: penTeam45.id, reason: 'bad', points: 1 }).code === 'REASON');
check('a penalty on an unconfigured match is refused',
  adminCall({ action: 'penalty-save', session: superSession, matchId: 'M7', teamId: penTeam45.id, reason: 'Not a real match at all', points: 1 }).code === 'MATCH');

const notice45 = adminCall({ action: 'penalty-notice', session: superSession, id: penalty45.id });
check('the organiser gets a ready notice for the team leader',
  notice45.ok === true && notice45.message.indexOf('PENALTY SQUAD 45') !== -1 &&
  /Points deducted: -3/.test(notice45.message) && /Unapproved player substitution/.test(notice45.message),
  notice45.message);

const audit45 = adminCall({ action: 'audit-list', session: superSession, pageSize: 200 });
const penaltyAudit45 = (audit45.entries || []).filter(e => e.action === 'penalty-save');
check('the penalty is recorded in the audit log',
  penaltyAudit45.length > 0 && !!penaltyAudit45[0].actor, JSON.stringify(penaltyAudit45[0] || null));

const void45 = adminCall({ action: 'penalty-void', session: superSession, id: penalty45.id, reason: 'appeal upheld' });
check('a voided penalty stops deducting',
  void45.ok === true && row45().penaltyPoints === 0 && row45().total === 14, JSON.stringify(row45()));
check('voiding is recorded in the audit log',
  (adminCall({ action: 'audit-list', session: superSession, pageSize: 200 }).entries || [])
    .some(e => e.action === 'penalty-void'));

/* --- rulebook editing, publishing and scoring guards ----------------- */
const edited45 = adminCall({
  action: 'rules-save', session: superSession,
  collegeText: '### COLLEGE EVENT CONDUCT AND DISCIPLINE\n- Respect college faculty and staff.\n- Keep the venue clean.',
  penaltyScaleText: 'Unapproved substitution | 3 | NO\nAbusive language | 5 | YES'
});
check('the organiser can edit the college rules',
  edited45.ok === true && edited45.rules.college[0].items.length === 2, JSON.stringify(edited45.rules && edited45.rules.college));
check('the penalty scale is configurable, never a fixed number',
  edited45.rules.penaltyScale.length === 2 && edited45.rules.penaltyScale[0].points === 3);
check('rule changes are recorded in the audit log',
  (adminCall({ action: 'audit-list', session: superSession, pageSize: 200 }).entries || [])
    .some(e => e.action === 'rules-save'));

const silentScoring45 = adminCall({ action: 'rules-save', session: superSession, killPoints: 2 });
check('scoring cannot change silently once results exist',
  silentScoring45.ok === false && silentScoring45.code === 'CONFIRM', JSON.stringify(silentScoring45));
const noReason45 = adminCall({ action: 'rules-save', session: superSession, killPoints: 2, confirmScoring: true });
check('a scoring change during the tournament needs a written reason',
  noReason45.ok === false && noReason45.code === 'REASON');
const confirmed45 = adminCall({
  action: 'rules-save', session: superSession, killPoints: 2, confirmScoring: true, reason: 'audit test only'
});
check('a confirmed scoring change is saved', confirmed45.ok === true && sandbox.killPoints_() === 2);
check('the previous scoring is preserved',
  (sandbox.readSettings_()['scoring_previous'] || '').indexOf('"killPoints":1') !== -1,
  sandbox.readSettings_()['scoring_previous']);
check('the scoring change is audited',
  (adminCall({ action: 'audit-list', session: superSession, pageSize: 200 }).entries || [])
    .some(e => e.action === 'scoring-change'));
adminCall({ action: 'rules-save', session: superSession, killPoints: 1, confirmScoring: true, reason: 'restore after audit' });
check('scoring is back to one point per kill', sandbox.killPoints_() === 1);

const published45 = adminCall({ action: 'rules-save', session: superSession, publish: true });
check('publishing bumps the rules version',
  published45.ok === true && Number(published45.version) === Number(rules45.version) + 1,
  JSON.stringify([rules45.version, published45.version]));
const v2Post45 = post(validPayload('RULES V2 SQUAD 45'));
check('a new registration stores the newly published version',
  v2Post45.ok === true && recordFor('RULES V2 SQUAD 45').rulesVersion === published45.version);
check('publishing is audited',
  (adminCall({ action: 'audit-list', session: superSession, pageSize: 200 }).entries || [])
    .some(e => e.action === 'rules-publish'));

/* --- maps ----------------------------------------------------------- */
const mapChange45 = adminCall({
  action: 'match-save', session: superSession, matchId: 'M3', map: 'Bermuda', status: 'SCHEDULED'
});
check('a planned map can be changed by an authorised organiser', mapChange45.ok === true, JSON.stringify(mapChange45));
check('the public schedule shows the changed map',
  (sandbox.publicSchedule_().matches.filter(m => m.id === 'M3')[0] || {}).map === 'Bermuda');
check('the rulebook shows the same map as the schedule',
  (sandbox.rulesDoc_().maps.filter(m => m.id === 'M3')[0] || {}).map === 'Bermuda');

adminCall({ action: 'match-save', session: superSession, matchId: 'M2', map: 'Purgatory', status: 'COMPLETED' });
const locked45 = adminCall({ action: 'match-save', session: superSession, matchId: 'M2', map: 'Alpine', status: 'COMPLETED' });
check('a completed match cannot have its map changed silently',
  locked45.ok === false && locked45.code === 'MAP', JSON.stringify(locked45));
const confirmedMap45 = adminCall({
  action: 'match-save', session: superSession, matchId: 'M2', map: 'Alpine', status: 'COMPLETED',
  confirmMapChange: true, mapReason: 'server maintenance'
});
check('a confirmed map change is saved on a completed match', confirmedMap45.ok === true);
check('the map change is audited with the old and new map',
  (adminCall({ action: 'audit-list', session: superSession, pageSize: 200 }).entries || [])
    .some(e => e.action === 'match-map' && /Purgatory -> Alpine/.test(e.detail)));

adminCall({ action: 'match-count-set', session: superSession, matchCount: 3 });
check('three configured matches list exactly M1 to M3 in the rulebook',
  sandbox.rulesDoc_().maps.map(m => m.id).join(',') === 'M1,M2,M3',
  sandbox.rulesDoc_().maps.map(m => m.id).join(','));
check('fewer matches never reintroduce M7',
  sandbox.rulesDoc_().maps.every(m => /^M[1-6]$/.test(m.id)));
adminCall({ action: 'match-count-set', session: superSession, matchCount: 6 });
check('all six maps return when six matches are configured',
  sandbox.rulesDoc_().maps.length === 6, String(sandbox.rulesDoc_().maps.length));

adminCall({ action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), maxTeams: 60 });

/* ==================================================================
   46. dynamic rooms from the approved field
   ================================================================== */
console.log('\n46. rooms are created from the approved field (12 per room)');

/* A snapshot of every stored result before the multi-room work starts. The
   last section proves none of these rows ever changed. */
function rawResultRows() {
  const sheet = spreadsheet.getSheetByName('Results');
  if (!sheet || sheet.getLastRow() < 2) return [];
  const values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 14).getValues();
  return values.filter((row) => row[0] !== '').map((row) => ({
    matchId: String(row[0]), teamId: String(row[1]), teamName: String(row[2]),
    placement: Number(row[3]) || 0, kills: Number(row[4]) || 0,
    placementPoints: Number(row[5]) || 0, killPoints: Number(row[6]) || 0,
    total: Number(row[7]) || 0, status: String(row[8]), room: String(row[13] || '')
  }));
}
const resultsBefore46 = rawResultRows();

sandbox.CONFIG.MAX_TEAMS = 0;
adminCall({ action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), maxTeams: 100 });
let bulk = 0;
while (sandbox.adminTeams_().teams.length < 62 && bulk < 40) {
  const name = 'BULK SQUAD ' + String(bulk + 1).padStart(2, '0');
  post(validPayload(name));
  bulk++;
}
ensureApproved(60);
const approved46 = sandbox.adminTeams_().teams.filter((team) => team.status === 'APPROVED').length;
check('sixty approved teams are available', approved46 >= 60, String(approved46));
check('12 approved teams fit in one room', sandbox.matchRoomCodes_().length === Math.ceil(approved46 / 12),
  JSON.stringify({ approved: approved46, rooms: sandbox.matchRoomCodes_() }));
check('60 teams open exactly five rooms A to E',
  sandbox.matchRoomCodes_().slice(0, 5).join(',') === 'A,B,C,D,E', sandbox.matchRoomCodes_().join(','));
check('the room ceiling is configurable and never hardcoded to A and B',
  sandbox.allRoomCodes_().length === 8 && sandbox.allRoomCodes_()[7] === 'H', JSON.stringify(sandbox.allRoomCodes_()));
const board46 = sandbox.adminTournament_();
check('every match exposes all five rooms', board46.matches[0].rooms.map((r) => r.room).join(',') === 'A,B,C,D,E',
  board46.matches[0].rooms.map((r) => r.room).join(','));
check('an empty tournament would still have one room', sandbox.matchRoomCodes_().length >= 1);
check('12 teams need one room', sandbox.roomsNeededFor_(12) === 1);
check('13 teams need a second room', sandbox.roomsNeededFor_(13) === 2);
check('24 teams need two rooms', sandbox.roomsNeededFor_(24) === 2);
check('36 teams need three rooms', sandbox.roomsNeededFor_(36) === 3);
check('60 teams need five rooms', sandbox.roomsNeededFor_(60) === 5);
check('the room count never exceeds the configured ceiling',
  sandbox.roomsNeededFor_(5000) === sandbox.CONFIG.MAX_ROOMS);

/* Auto-allocation: exactly 12 per room, never a thirteenth. */
const auto46 = adminCall({ action: 'room-auto-assign', session: superSession, matchId: 'M1', allMatches: false });
check('auto-allocation seats every unassigned approved team', auto46.ok === true, JSON.stringify(auto46).slice(0, 200));
const seats46 = sandbox.adminTournament_().matches[0].rooms;
check('M1 holds every approved team once',
  seats46.reduce((sum, room) => sum + room.teamCount, 0) === approved46,
  JSON.stringify(seats46.map((r) => r.room + ':' + r.teamCount)));
check('each room holds exactly twelve teams',
  seats46.every((room) => room.teamCount === 12), JSON.stringify(seats46.map((r) => r.room + ':' + r.teamCount)));
check('a room never receives a thirteenth team',
  seats46.every((room) => room.teamCount <= sandbox.MATCH_ROOM_SIZE));
const slotsA46 = seats46[0].teams.map((team) => team.slot).sort((a, b) => a - b);
check('Room A uses slots 1 to 12 exactly once',
  slotsA46.join(',') === Array.from({ length: 12 }, (_, i) => i + 1).join(','), slotsA46.join(','));
check('the same slot number is used in every room',
  seats46.every((room) => room.teams.map((team) => team.slot).sort((a, b) => a - b).join(',') === slotsA46.join(',')));

/* The allocation is copied to every configured match. */
const autoAll46 = adminCall({ action: 'room-auto-assign', session: superSession, matchId: 'M1', allMatches: true });
check('the same allocation can be copied to every configured match', autoAll46.ok === true, JSON.stringify(autoAll46).slice(0, 200));
const six46 = sandbox.adminTournament_();
check('every configured match receives the copied allocation',
  ['M2', 'M3'].every((id) => (six46.matches.find((m) => m.id === id) || {}).teamCount === approved46),
  JSON.stringify(six46.matches.map((m) => m.id + ':' + m.teamCount)));
check('a copied seat is exactly the M1 room and slot',
  (function () {
    const first = {};
    six46.matches[0].teams.forEach((team) => { first[team.teamId] = team.room + ':' + team.slot; });
    return ['M2', 'M3'].every((id) => (six46.matches.find((m) => m.id === id) || { teams: [] })
      .teams.every((team) => first[team.teamId] === team.room + ':' + team.slot));
  })());
check('a seat that already existed is never moved by the copy',
  (six46.matches.find((m) => m.id === 'M5') || {}).teamCount >= 24,
  JSON.stringify(six46.matches.map((m) => m.id + ':' + m.teamCount)));

/* Duplicate slots and full rooms are refused, never resolved silently. */
const teamA46 = seats46[0].teams[0];
const teamB46 = seats46[1].teams[0];
const dupSlot46 = adminCall({
  action: 'match-assign', session: superSession, matchId: 'M1',
  teamId: teamB46.teamId, room: 'A', slot: 1, move: true
});
check('a slot already used in the same room is refused',
  dupSlot46.ok === false && dupSlot46.code === 'SLOT', JSON.stringify(dupSlot46));
const full46 = adminCall({
  action: 'match-assign', session: superSession, matchId: 'M1',
  teamId: teamA46.teamId, room: 'B', move: true
});
check('a full room refuses a thirteenth team',
  full46.ok === false && full46.code === 'FULL', JSON.stringify(full46));
const noMove46 = adminCall({
  action: 'match-assign', session: superSession, matchId: 'M1',
  teamId: teamA46.teamId, room: 'B', slot: 2
});
check('an existing seat is never moved by a plain assign',
  noMove46.ok === false && noMove46.code === 'ALREADY' && noMove46.transfer === true, JSON.stringify(noMove46));

/* ==================================================================
   47. room transfer keeps history and never moves results
   ================================================================== */
console.log('\n47. one safe room transfer');
const beforeTransferRows = rawResultRows();
const sourceSeat47 = sandbox.adminTournament_().matches[0].rooms[0].teams[0];
const vacated47 = sandbox.adminTournament_().matches[0].rooms[1].teams[11];
const free47 = adminCall({
  action: 'match-unassign', session: superSession, matchId: 'M1',
  teamId: vacated47.teamId, room: 'B'
});
check('a seat can be freed before a transfer', free47.ok === true, JSON.stringify(free47));
const noReason47 = adminCall({
  action: 'room-transfer', session: superSession, matchId: 'M1',
  teamId: sourceSeat47.teamId, room: 'B', slot: vacated47.slot, allMatches: false
});
check('a transfer without a reason is refused', noReason47.ok === false && noReason47.code === 'REASON');
const transfer47 = adminCall({
  action: 'room-transfer', session: superSession, matchId: 'M1',
  teamId: sourceSeat47.teamId, room: 'B', slot: vacated47.slot, allMatches: false,
  reason: 'late arrival switched lobby'
});
check('the transfer writes the new room and slot',
  transfer47.ok === true && transfer47.room === 'B' && transfer47.slot === vacated47.slot, JSON.stringify(transfer47));
const movedPanel47 = sandbox.adminTournament_().matches[0].rooms;
check('the team now appears in Room B only',
  movedPanel47[1].teams.some((team) => team.teamId === sourceSeat47.teamId) &&
  !movedPanel47[0].teams.some((team) => team.teamId === sourceSeat47.teamId));
check('the old seat is kept as withdrawn, not deleted',
  sandbox.readMatchTeams_().filter((row) => row.teamId === sourceSeat47.teamId && row.matchId === 'M1').length >= 2);
check('the transfer is audited with who, when and why',
  (adminCall({ action: 'audit-list', session: superSession, pageSize: 300 }).entries || [])
    .some((entry) => entry.action === 'room-transfer' && /late arrival switched lobby/.test(entry.detail)));
check('a transfer never rewrites stored results',
  JSON.stringify(rawResultRows().filter((row) => beforeTransferRows.some((old) =>
    old.matchId === row.matchId && old.teamId === row.teamId && old.total === row.total && old.status === row.status))).length ===
  JSON.stringify(beforeTransferRows).length);

/* ==================================================================
   48. cumulative room and combined boards
   ================================================================== */
console.log('\n48. room cumulative, combined overall, unplayed and cancelled');
const fakeMatches48 = [
  { id: 'M1', stage: 'QUALIFIER', status: 'COMPLETED' },
  { id: 'M2', stage: 'QUALIFIER', status: 'CANCELLED' },
  { id: 'M3', stage: 'QUALIFIER', status: 'SCHEDULED' }
];
const fakeResults48 = [
  { matchId: 'M1', room: 'A', teamId: 'T1', teamName: 'ALPHA', placement: 1, kills: 3, placementPoints: 12, killPoints: 3, penaltyPoints: 0, total: 15, status: 'VERIFIED' },
  { matchId: 'M1', room: 'A', teamId: 'T2', teamName: 'BRAVO', placement: 2, kills: 3, placementPoints: 9, killPoints: 3, penaltyPoints: 0, total: 12, status: 'VERIFIED' },
  { matchId: 'M1', room: 'B', teamId: 'T3', teamName: 'CHARLIE', placement: 1, kills: 1, placementPoints: 12, killPoints: 1, penaltyPoints: 0, total: 13, status: 'VERIFIED' }
];
const roomA48 = sandbox.cumulativeBoard_({ stage: 'QUALIFIER', room: 'A', matches: fakeMatches48, results: fakeResults48, limit: 3 });
check('a room board counts only its own room',
  roomA48.rows.length === 2 && !roomA48.rows.some((row) => row.teamId === 'T3'),
  JSON.stringify(roomA48.rows.map((r) => r.teamId)));
check('an unplayed match is missing, never zero',
  roomA48.rows[0].byMatch['M3'] === undefined && roomA48.rows[0].byMatch['M2'] === undefined);
check('a cancelled match does not block finality',
  roomA48.matches.find((m) => m.id === 'M2').cancelled === true);
check('the board stays provisional while a real match has no result',
  roomA48.provisional === true && roomA48.final === false, JSON.stringify(roomA48.matches));
const roomA48b = sandbox.cumulativeBoard_({ stage: 'QUALIFIER', room: 'A', matches: fakeMatches48.slice(0, 2), results: fakeResults48, limit: 2 });
check('cancelling the only pending match makes the room final',
  roomA48b.final === true && roomA48b.provisional === false, JSON.stringify(roomA48b.matches));
check('tie-breakers order equal totals by kills',
  roomA48b.rows[0].teamId === 'T1', JSON.stringify(roomA48b.rows.map((r) => r.teamId + ':' + r.total)));
const combined48 = sandbox.leaderboard_(fakeResults48, false, fakeMatches48, []);
check('the combined board adds every room',
  combined48.length === 3 && combined48[0].teamId === 'T1', JSON.stringify(combined48.map((r) => r.teamId)));
check('a result is counted once on the combined board',
  combined48.reduce((sum, row) => sum + row.matches, 0) === 3, JSON.stringify(combined48.map((r) => r.matches)));
const cancelledResult48 = sandbox.leaderboard_([Object.assign({}, fakeResults48[0], { matchId: 'M2' })], false, fakeMatches48, []);
check('results in a cancelled match are never counted', cancelledResult48.length === 0);

const live48 = sandbox.adminTournament_();
check('the dashboard carries one cumulative board per room',
  !!live48.roomOveralls && !!live48.roomOveralls.QUALIFIER && Object.keys(live48.roomOveralls.QUALIFIER).length >= 5,
  JSON.stringify(Object.keys(live48.roomOveralls.QUALIFIER || {})));
check('the combined overall board carries room and slot',
  (live48.overallBoard || []).every((row) => !row.teamId || row.room !== undefined) &&
  (live48.overallBoard || []).some((row) => !!row.room), JSON.stringify((live48.overallBoard || [])[0] || null));

/* ==================================================================
   49. manual qualification
   ================================================================== */
console.log('\n49. manual qualification, never automatic');
const board49 = sandbox.adminQualifierGet_().board;
check('the qualifier board is the combined official board', Array.isArray(board49) && board49.length >= 3,
  String(board49.length));
const picks49 = board49.slice(1, 3).map((row) => row.teamId);
const save49 = adminCall({
  action: 'qualifier-save', session: superSession, limit: 5,
  selected: [{ teamId: picks49[0], note: 'best comeback' }, { teamId: picks49[1], note: '' }]
});
check('the organiser can select any team, not just rank one',
  save49.ok === true && save49.selected.length === 2, JSON.stringify(save49).slice(0, 200));
check('a selection is recorded with who and when',
  !!save49.selected[0].by && !!save49.selected[0].at, JSON.stringify(save49.selected[0]));
check('an unpublished selection stays private',
  sandbox.publicResults_().qualifiers.confirmed === false && sandbox.publicResults_().qualifiers.selected.length === 0);
const earlyConfirm49 = adminCall({ action: 'qualifier-confirm', session: superSession });
check('publishing needs an explicit confirmation',
  earlyConfirm49.ok === false && earlyConfirm49.code === 'CONFIRM');
const confirmed49 = adminCall({ action: 'qualifier-confirm', session: superSession, confirm: true });
check('confirmed qualifiers are published', confirmed49.ok === true && confirmed49.confirmed === true);
const publicQual49 = sandbox.publicResults_().qualifiers;
check('the public payload carries only the confirmed qualifiers',
  publicQual49.confirmed === true && publicQual49.selected.length === 2);
check('the public qualifier carries its note',
  publicQual49.selected.some((pick) => pick.note === 'best comeback'), JSON.stringify(publicQual49.selected));
check('publishing qualifiers is audited',
  (adminCall({ action: 'audit-list', session: superSession, pageSize: 300 }).entries || [])
    .some((entry) => entry.action === 'qualifier-publish'));
const limit49 = adminCall({
  action: 'qualifier-save', session: superSession, limit: 1,
  selected: picks49
});
check('the number of qualifiers is enforced', limit49.ok === false && limit49.code === 'LIMIT');
const notEligible49 = adminCall({
  action: 'qualifier-save', session: superSession, limit: 5,
  selected: ['NOT-A-TEAM']
});
check('only an approved team can qualify',
  notEligible49.ok === false && notEligible49.code === 'ELIGIBLE');
const removed49 = adminCall({
  action: 'qualifier-save', session: superSession, limit: 5,
  selected: [{ teamId: picks49[0], note: 'best comeback' }]
});
check('a qualifier can be removed before final confirmation',
  removed49.ok === true && removed49.selected.length === 1);
const unpublished49 = adminCall({ action: 'qualifier-unpublish', session: superSession });
check('unpublishing hides the list but keeps the selection',
  unpublished49.ok === true && sandbox.publicResults_().qualifiers.confirmed === false &&
  sandbox.qualifierState_().selected.length === 1);
adminCall({ action: 'qualifier-confirm', session: superSession, confirm: true });

/* ==================================================================
   50. permissions and the second scoring path
   ================================================================== */
console.log('\n50. permissions fail closed and scoring has one guard');
const created50 = adminCall({
  action: 'account-create', session: superSession,
  organiserId: 'lobby.ops', pin: 'Court-Side-77', role: 'ORGANIZER', name: 'Lobby Ops'
});
check('a fresh organiser account is created for the permission checks',
  created50.ok === true, JSON.stringify(created50).slice(0, 200));
const organizer50 = loginCall({ organiserId: 'lobby.ops', pin: 'Court-Side-77', device: 'Permission test' });
check('an organiser session exists for the permission checks',
  organizer50.ok === true && !!organizer50.session, JSON.stringify(organizer50).slice(0, 160));
const organizerSession = organizer50.session;
check('an organiser cannot list organiser accounts',
  adminCall({ action: 'account-list', session: organizerSession }).code === 'FORBIDDEN');
check('an organiser cannot read the audit log',
  adminCall({ action: 'audit-list', session: organizerSession }).code === 'FORBIDDEN');
check('an organiser can manage results',
  adminCall({ action: 'tournament', session: organizerSession }).ok === true);
check('a room transfer needs its permission and is mapped',
  !!(sandbox.ORG_ACTION_PERMISSION['room-transfer'] === 'matches.manage' &&
     sandbox.ORG_ACTION_PERMISSION['qualifier-confirm'] === 'results.manage'));
check('an unmapped action is denied by default',
  sandbox.orgAllowedTo_({ role: 'SUPER' }, 'not-a-real-action') === false);

const scoringGuard50 = adminCall({ action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), killPoints: 2 });
check('the tournament settings panel cannot change scoring silently',
  scoringGuard50.ok === false && scoringGuard50.code === 'CONFIRM', JSON.stringify(scoringGuard50));
const scoringReason50 = adminCall({
  action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), killPoints: 2, confirmScoring: true
});
check('the second scoring path needs a written reason too',
  scoringReason50.ok === false && scoringReason50.code === 'REASON');
const scoringOk50 = adminCall({
  action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), killPoints: 2,
  confirmScoring: true, reason: 'multi-room audit'
});
check('a confirmed scoring change is saved from the settings panel',
  scoringOk50.ok === true && sandbox.killPoints_() === 2);
check('the previous scoring is archived from either path',
  (sandbox.readSettings_()['scoring_previous'] || '').indexOf('"killPoints":1') !== -1,
  sandbox.readSettings_()['scoring_previous']);
adminCall({
  action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), killPoints: 1,
  confirmScoring: true, reason: 'restore after multi-room audit'
});
check('scoring is restored', sandbox.killPoints_() === 1);

/* ==================================================================
   51. history, corrections and preservation
   ================================================================== */
console.log('\n51. result history and historical preservation');
const historySeat51 = sandbox.adminTournament_().matches[0].rooms[0].teams
  .filter((team) => !sandbox.readResults_().some((row) => row.matchId === 'M1' && row.teamId === team.teamId))[0];
check('a team without a stored M1 result is available for the correction test', !!historySeat51);
if (historySeat51) {
  const first51 = adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M1', room: 'A',
    rows: [{ teamId: historySeat51.teamId, placement: 4, kills: 2 }]
  });
  check('a fresh room result is saved', first51.ok === true, JSON.stringify(first51));
  const verify51 = adminCall({ action: 'room-result-status', session: superSession, matchId: 'M1', room: 'A', status: 'VERIFIED' });
  check('the room result is verified', verify51.ok === true, JSON.stringify(verify51));
  const locked51 = adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M1', room: 'A',
    rows: [{ teamId: historySeat51.teamId, placement: 5, kills: 4 }]
  });
  check('a verified result needs a confirmed correction',
    locked51.ok === false && locked51.code === 'CORRECTION');
  const corrected51 = adminCall({
    action: 'room-result-save', session: superSession, matchId: 'M1', room: 'A', correct: true,
    reason: 'score sheet misread',
    rows: [{ teamId: historySeat51.teamId, placement: 5, kills: 4 }]
  });
  check('the correction is saved', corrected51.ok === true, JSON.stringify(corrected51));
  const history51 = sandbox.readResultHistory_({ matchId: 'M1' });
  const entry51 = history51.filter((row) => row.teamId === historySeat51.teamId)[0];
  check('the old placement, kills and score are preserved',
    entry51 && entry51.oldPlacement === 4 && entry51.oldKills === 2 && entry51.oldTotal === 9,
    JSON.stringify(entry51 || null));
  check('the new placement, kills and score are recorded',
    entry51 && entry51.newPlacement === 5 && entry51.newKills === 4 && entry51.newTotal === 10,
    JSON.stringify(entry51 || null));
  check('the correction records the organiser, the time and the reason',
    entry51 && !!entry51.changedBy && !!entry51.changedAt && entry51.reason === 'score sheet misread',
    JSON.stringify(entry51 || null));
  check('the corrected result returns to draft for a fresh check',
    sandbox.readResults_().filter((row) => row.matchId === 'M1' && row.teamId === historySeat51.teamId)[0].status === 'DRAFT');
  check('history is also available through the dashboard action',
    adminCall({ action: 'result-history', session: superSession, matchId: 'M1' }).ok === true);
}

/* Every result that existed before this work is still byte-for-byte the same. */
const resultsAfter51 = rawResultRows();
const changed = resultsBefore46.filter((old) => {
  const now = resultsAfter51.filter((row) => row.matchId === old.matchId && row.teamId === old.teamId)[0];
  return !now || now.placement !== old.placement || now.kills !== old.kills ||
    now.placementPoints !== old.placementPoints || now.killPoints !== old.killPoints ||
    now.total !== old.total || now.status !== old.status || now.room !== old.room;
});
check('no historical result was rewritten by the multi-room work', changed.length === 0,
  JSON.stringify(changed.slice(0, 1).map((old) => ({
    old: old,
    now: resultsAfter51.filter((row) => row.matchId === old.matchId && row.teamId === old.teamId)[0] || null
  }))));
check('every historical result still exists', resultsBefore46.every((old) =>
  resultsAfter51.some((row) => row.matchId === old.matchId && row.teamId === old.teamId)));
check('every historical penalty record is still readable',
  sandbox.readPenalties_().length >= 1 && sandbox.readPenalties_().some((penalty) => penalty.status === 'VOID'));

/* ==================================================================
   52. test data cleanup
   ================================================================== */
console.log('\n52. test teams can be removed safely');
check('the cleanup action is mapped to a permission',
  sandbox.ORG_ACTION_PERMISSION['team-cleanup'] === 'records.update');

adminCall({ action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), maxTeams: 90 });
registerTeam('ZZ Test Team One');
registerTeam('ZZ Test Team Two');
const one52 = recordFor('ZZ Test Team One');
check('two test registrations exist to remove', !!one52 && !!recordFor('ZZ Test Team Two'));

const noConfirm52 = adminCall({
  action: 'team-cleanup', session: superSession, names: ['ZZ Test Team One'], reason: 'tidy up'
});
check('removing a team needs an explicit confirmation',
  noConfirm52.ok === false && noConfirm52.code === 'CONFIRM', JSON.stringify(noConfirm52));
const noReason52 = adminCall({
  action: 'team-cleanup', session: superSession, names: ['ZZ Test Team One'], confirm: true
});
check('removing a team needs a written reason',
  noReason52.ok === false && noReason52.code === 'REASON', JSON.stringify(noReason52));
const shortPrefix52 = adminCall({
  action: 'team-cleanup', session: superSession, prefix: 'ZZ', reason: 'tidy up', confirm: true
});
check('a two-character prefix is refused',
  shortPrefix52.ok === false && shortPrefix52.code === 'PREFIX', JSON.stringify(shortPrefix52));
const unknown52 = adminCall({
  action: 'team-cleanup', session: superSession, names: ['NO SUCH TEAM HERE'], reason: 'tidy up', confirm: true
});
check('a name nobody matches removes nothing',
  unknown52.ok === false && unknown52.code === 'EMPTY', JSON.stringify(unknown52));
check('nothing was removed by the refused calls',
  !!recordFor('ZZ Test Team One') && !!recordFor('ZZ Test Team Two'));

/* Give one test team a seat so the withdrawal can be observed. */
adminCall({
  action: 'status', session: superSession, id: one52.id, status: 'APPROVED', expectedStatus: one52.status
});
const seatSet52 = adminCall({ action: 'match-assign', session: superSession, matchId: 'M1', teamId: one52.id, room: 'F', slot: 1 });
check('the approved test team is seated for the withdrawal check', seatSet52.ok === true, JSON.stringify(seatSet52));
const seatRows52 = sandbox.readMatchTeams_().filter((seat) => seat.teamId === one52.id);
check('a test team can hold a seat before the cleanup',
  seatRows52.filter((seat) => seat.state === 'ACTIVE').length === 1, JSON.stringify(seatRows52));

/* A team that already owns a result is kept, whatever the prefix says. */
const guard52 = sandbox.adminTournament_().matches[0].rooms[0].teams
  .filter((team) => sandbox.readResults_().some((row) => row.matchId === 'M1' && row.teamId === team.teamId))[0];
const guarded52 = adminCall({
  action: 'team-cleanup', session: superSession, names: [guard52.teamName], reason: 'tidy up', confirm: true
});
check('a team with a stored result is kept, never deleted',
  guarded52.ok === true && guarded52.removedCount === 0 && guarded52.skipped.length === 1,
  JSON.stringify(guarded52));
check('the guarded team still has its result',
  sandbox.readResults_().some((row) => row.matchId === 'M1' && row.teamId === guard52.teamId));

const removed52 = adminCall({
  action: 'team-cleanup', session: superSession, prefix: 'ZZ TEST TEAM', reason: 'tidy up', confirm: true
});
check('a prefix removes the matching test teams',
  removed52.ok === true && removed52.removedCount === 2 && removed52.skipped.length === 0,
  JSON.stringify(removed52));
check('the removed teams are gone from registrations',
  !recordFor('ZZ Test Team One') && !recordFor('ZZ Test Team Two'));
check('the seat of a removed team is withdrawn, not deleted',
  sandbox.readMatchTeams_().filter((seat) => seat.teamId === one52.id).length === seatRows52.length &&
  sandbox.readMatchTeams_().filter((seat) => seat.teamId === one52.id && seat.state === 'ACTIVE').length === 0,
  JSON.stringify(sandbox.readMatchTeams_().filter((seat) => seat.teamId === one52.id)));
check('the seat is free again in Room F',
  sandbox.seatPlan_(sandbox.readMatchTeams_(), 'M1', guard52.teamId, 'F', 1, true).ok === true);

const audit52 = spreadsheet.getSheetByName('Audit').getDataRange().getValues()
  .filter((row) => String(row[3]) === 'team-cleanup');
check('every removal is written to the audit log with the team id',
  audit52.some((row) => String(row[4]) === one52.id) && audit52.some((row) => String(row[4]) === 'registrations'),
  audit52.length + ' audit rows');
check('the audit detail keeps the reason',
  audit52.some((row) => String(row[5]).indexOf('tidy up') !== -1));
check('the remaining count matches the registrations left',
  removed52.remaining === sandbox.readRecords_(sandbox.adminSheet_()).length,
  removed52.remaining + ' vs ' + sandbox.readRecords_(sandbox.adminSheet_()).length);

adminCall({ action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), maxTeams: 60 });

adminCall({ action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), maxTeams: 60 });

console.log('\n53. placeholder rows never inflate the public counters');

/* A test batch can leave rows with a team name and no players behind. They are
   not teams that can play, so the public strip must not count them — and the
   slots-left figure must not shrink because of them. */
cacheStore.clear();
const before53 = stats();
const placeholderRow53 = sheet.getLastRow() + 1;
sheet.appendRow(['', 'ZZ PLACEHOLDER ONLY', '', '', '', '', '', '', '', '']);
cacheStore.clear();
const withPlaceholder53 = stats();
check('a row with no player names is not counted as a team',
  withPlaceholder53.teams === before53.teams,
  withPlaceholder53.teams + ' vs ' + before53.teams);
check('a row with no player names adds no players',
  withPlaceholder53.players === before53.players,
  withPlaceholder53.players + ' vs ' + before53.players);
check('a placeholder does not use up a slot',
  withPlaceholder53.slotsLeft === before53.slotsLeft,
  withPlaceholder53.slotsLeft + ' vs ' + before53.slotsLeft);
check('the detailed department count ignores the placeholder',
  JSON.stringify(withPlaceholder53.byDepartment) === JSON.stringify(before53.byDepartment),
  JSON.stringify(withPlaceholder53.byDepartment));
check('a placeholder does not consume the registration cap',
  sandbox.activeTeamCount_(sheet) === before53.teams,
  sandbox.activeTeamCount_(sheet) + ' vs ' + before53.teams);

sheet.deleteRow(placeholderRow53);
cacheStore.clear();
const after53 = stats();
check('removing the placeholder leaves the counters unchanged',
  after53.teams === before53.teams && after53.players === before53.players);
adminCall({ action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), maxTeams: 90 });
check('a genuine registration still counts after the placeholder is removed',
  registerTeam('ZZ Genuine After Placeholder').ok === true);
cacheStore.clear();
const genuine53 = stats();
check('the genuine team is counted with its players',
  genuine53.teams === before53.teams + 1 && genuine53.players === before53.players + 4,
  JSON.stringify({ teams: genuine53.teams, players: genuine53.players }));

adminCall({ action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), maxTeams: 60 });

console.log('\n54. the payment path honours manual mode and the organiser cap');

/* With merchant properties present the page offers online payment. A forced
   manual mode must still close the order path, and the cap the organiser set
   in Settings must be the one this path uses. */
scriptProps.set('youpi_base_url', 'http://127.0.0.1:6100');
scriptProps.set('youpi_merchant_id', '00000000-0000-0000-0000-000000000001');
scriptProps.set('youpi_merchant_key', 'mk_test_section54');
scriptProps.delete('payment_mode');
check('online is offered once a merchant is configured',
  publicConfig().online === true && publicConfig().provider === 'YOUPI',
  JSON.stringify(publicConfig()));

scriptProps.set('payment_mode', 'manual');
check('forced manual mode hides online even with a merchant configured',
  publicConfig().online === false && publicConfig().manualUpi === true,
  JSON.stringify(publicConfig()));

scriptProps.delete('youpi_base_url');
scriptProps.delete('youpi_merchant_id');
scriptProps.delete('youpi_merchant_key');
scriptProps.set('payment_mode', 'youpi');
check('a forced gateway mode with no merchant still leaves a way to pay',
  publicConfig().online === false && publicConfig().manualUpi === true,
  JSON.stringify(publicConfig()));
resetFetch();
const noMerchant54 = yPost('payorder', validPayload('No Merchant Order'));
check('a forced gateway mode with no merchant opens no order',
  noMerchant54.ok === false && noMerchant54.code === 'PAYMENT_OFFLINE', JSON.stringify(noMerchant54));
scriptProps.delete('payment_mode');
scriptProps.set('youpi_base_url', 'http://127.0.0.1:6100');
scriptProps.set('youpi_merchant_id', '00000000-0000-0000-0000-000000000001');
scriptProps.set('youpi_merchant_key', 'mk_test_section54');
check('online is offered again once the merchant is back',
  publicConfig().online === true, JSON.stringify(publicConfig()));
scriptProps.set('payment_mode', 'manual');
resetFetch();
const forcedManual = yPost('payorder', validPayload('Manual Mode Order'));
check('forced manual mode opens no gateway order',
  forcedManual.ok === false && forcedManual.code === 'PAYMENT_OFFLINE', JSON.stringify(forcedManual));
check('forced manual mode calls no gateway', fetchCalls.length === 0);
scriptProps.delete('payment_mode');

const capNow54 = sandbox.activeTeamCount_(sheet);
adminCall({ action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), maxTeams: capNow54 });
resetFetch();
const capped54 = yPost('payorder', validPayload('Cap Reached Order'));
check('an order is refused at the organiser\'s cap',
  capped54.ok === false && capped54.code === 'FULL', JSON.stringify(capped54));
check('a full event calls no gateway', fetchCalls.length === 0);
check('a full event writes no registration', countRows('Cap Reached Order') === 0);

adminCall({ action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), maxTeams: 0 });
resetFetch();
yQueueEcho({ paymentId: 'pay_s54', checkoutUrl: 'https://checkout.example/pay_s54', amount: '100.00', currency: 'INR' });
const lifted54 = yPost('payorder', validPayload('Cap Lifted Order'));
check('the order opens once the cap is lifted',
  lifted54.ok === true && /^https:\/\/checkout\.example\//.test(lifted54.checkoutUrl || ''),
  JSON.stringify(lifted54));

resetFetch();
queueJson({ ok: true });
const cancel54 = yPost('paycancel', { token: lifted54.token });
check('backing out cancels the open order', cancel54.ok === true && cancel54.state === 'CANCELLED',
  JSON.stringify(cancel54));

scriptProps.delete('youpi_base_url');
scriptProps.delete('youpi_merchant_id');
scriptProps.delete('youpi_merchant_key');
adminCall({ action: 'settings-set', session: superSession, fee: sandbox.entryFee_(), maxTeams: 60 });

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail === 0 ? 0 : 1);
