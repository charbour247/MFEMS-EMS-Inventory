/**
 * MF&EMS Inventory — Google Sheets web app backend.
 * Paste into Code.gs (V8 runtime). Run verifySetup() before deployment.
 * All requests except ping require POST. Login returns a short-lived token.
 */

// 1. CONFIGURATION — matches the existing workbook.
const CONFIG = {
  spreadsheetId: '1HNm7G6D82PjMFFK1AjRqp57Sfc_SnCuWuIj0dT15vu0',
  tabs: {
    Inventory: ['name', 'cat', 'loc', 'qty', 'par', 'used', 'barcode'],
    Users: ['name', 'pin', 'role', 'status'],
    Transactions: ['Id', 'Barcode', 'Amount', 'Reason', 'User', 'Date', 'CreatedAt']
  },
  sessionSeconds: 3600,
  maxFailedLogins: 10,
  loginWindowMs: 5 * 60 * 1000
};

// 2. WEB APP ENTRY POINTS
function doGet() {
  // Health check only; never return account or inventory data to GET requests.
  return json_({ ok: true, service: 'MF&EMS Inventory' });
}

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      throw new Error('Invalid request.');
    }
    // Open only the configured spreadsheet, not a client-supplied ID.
    return json_(dispatch_(req));
  } catch (err) {
    return json_({ ok: false, error: String(err.message || err) });
  }
}

function dispatch_(req) {
  if (req.action === 'ping') return { ok: true, service: 'MF&EMS Inventory' };
  // Serialize reads and writes to prevent competing web app requests from
  // removing more stock than is available or logging stale quantities.
  return withLock_(() => {
    const ss = SpreadsheetApp.openById(CONFIG.spreadsheetId);
    if (req.action === 'login') return login_(ss, req.pin);

    const user = authenticate_(ss, req.token);
    switch (req.action) {
      case 'getData':
        return { ok: true, user: publicUser_(user), inventory: inventory_(ss) };
      case 'checkIn':
        return transact_(ss, user, req, false);
      case 'checkOut':
        return transact_(ss, user, req, true);
      case 'saveItem':
        requireAdmin_(user);
        return saveItem_(ss, user, req);
      case 'logout':
        CacheService.getScriptCache().remove('session:' + req.token);
        return { ok: true };
      default:
        throw new Error('Unknown action.');
    }
  });
}

// 3. PIN AUTHENTICATION AND PERMISSIONS
function login_(ss, pin) {
  const props = PropertiesService.getScriptProperties();
  const now = Date.now();
  let attempts = JSON.parse(props.getProperty('failedLogins') || '{"start":0,"count":0}');
  if (now - attempts.start >= CONFIG.loginWindowMs) attempts = { start: now, count: 0 };
  if (attempts.count >= CONFIG.maxFailedLogins) {
    throw new Error('Too many failed sign-ins. Try again in a few minutes.');
  }

  const matches = typeof pin === 'string' && /^\d{4}$/.test(pin)
    ? users_(ss).filter(u => u.pin === pin)
    : [];
  if (matches.length !== 1 || !isActive_(matches[0])) {
    attempts.count++;
    props.setProperty('failedLogins', JSON.stringify(attempts));
    throw new Error('Invalid PIN or inactive account.');
  }

  const user = matches[0];
  const token = Utilities.getUuid() + Utilities.getUuid();
  CacheService.getScriptCache().put(
    'session:' + token,
    JSON.stringify({ name: user.name, pin: user.pin }),
    CONFIG.sessionSeconds
  );
  return { ok: true, token, user: publicUser_(user) };
}

function authenticate_(ss, token) {
  if (typeof token !== 'string' || !/^[\da-f-]{72}$/i.test(token)) {
    throw new Error('Sign in first.');
  }
  const entry = CacheService.getScriptCache().get('session:' + token);
  if (!entry) throw new Error('Session expired. Sign in again.');
  const session = JSON.parse(entry);
  // Recheck live account status and privileges for every request.
  const matches = users_(ss).filter(u => u.pin === session.pin);
  if (matches.length !== 1 || matches[0].name !== session.name || !isActive_(matches[0])) {
    throw new Error('Account changed or disabled. Sign in again.');
  }
  return matches[0];
}

function users_(ss) {
  const sheet = tab_(ss, 'Users');
  return sheet.getDataRange().getDisplayValues().slice(1)
    .filter(row => row[0] || row[1])
    .map(row => ({
      name: row[0].trim(),
      pin: row[1].trim(),
      role: row[2].trim(),
      status: row[3].trim()
    }));
}

function isActive_(user) {
  return user.name !== '' && user.status.toLowerCase() === 'active';
}

function publicUser_(user) {
  return { name: user.name, role: user.role };
}

function requireAdmin_(user) {
  if (user.role.toLowerCase() !== 'administrator') {
    throw new Error('Administrator access required.');
  }
}

// 4. INVENTORY READS
function inventory_(ss) {
  const sheet = tab_(ss, 'Inventory');
  const range = sheet.getDataRange();
  const values = range.getValues();
  const display = range.getDisplayValues();
  return values.slice(1)
    .map((row, i) => ({
      name: display[i + 1][0].trim(),
      cat: display[i + 1][1].trim(),
      loc: display[i + 1][2].trim(),
      qty: numericOrNull_(row[3]),
      par: numericOrNull_(row[4]),
      used: numericOrNull_(row[5]),
      barcode: display[i + 1][6].trim()
    }))
    .filter(item => item.name || item.barcode);
}

function inventoryRow_(sheet, barcode, allowMissing) {
  const codes = sheet.getLastRow() > 1
    ? sheet.getRange(2, 7, sheet.getLastRow() - 1, 1).getDisplayValues()
    : [];
  const rows = [];
  codes.forEach((code, index) => {
    if (code[0].trim().toLowerCase() === barcode.toLowerCase()) rows.push(index + 2);
  });
  if (rows.length > 1) throw new Error('Duplicate barcode in Inventory: ' + barcode);
  if (!rows.length && !allowMissing) throw new Error('Barcode not found.');
  return rows[0] || null;
}

// 5. CHECK IN / CHECK OUT AND TRANSACTION LOG
function transact_(ss, user, req, checkout) {
  const sheet = tab_(ss, 'Inventory');
  const log = tab_(ss, 'Transactions');
  const barcode = requiredText_(req.barcode, 'Barcode');
  const quantity = wholeNumber_(req.quantity, 'Quantity', 1);
  const row = inventoryRow_(sheet, barcode, false);
  const qtyCell = sheet.getRange(row, 4);
  const usedCell = sheet.getRange(row, 6);
  if (qtyCell.getFormula() || (checkout && usedCell.getFormula())) {
    throw new Error('Quantity or used is formula-driven. Review the sheet before changing stock.');
  }
  const oldQty = qtyCell.getValue();
  const oldUsed = usedCell.getValue();
  const current = wholeNumber_(oldQty, 'Current stock', 0);
  const used = checkout ? wholeNumber_(oldUsed === '' ? 0 : oldUsed, 'Used', 0) : null;
  if (checkout && current < quantity) throw new Error('Insufficient inventory.');

  const amount = checkout ? -quantity : quantity;
  const nextQty = wholeNumber_(current + amount, 'New stock', 0);
  const nextUsed = checkout ? wholeNumber_(used + quantity, 'New used total', 0) : null;
  const id = Utilities.getUuid();
  const now = new Date();
  const actualBarcode = sheet.getRange(row, 7).getDisplayValue().trim();

  // Update the selected row only. If a log write fails, attempt to restore
  // stock and report failure. Sheets does not offer a cross-sheet transaction.
  try {
    qtyCell.setValue(nextQty);
    if (checkout) usedCell.setValue(nextUsed);
    SpreadsheetApp.flush();
    log.appendRow([
      id, literal_(actualBarcode), amount,
      checkout ? 'Check Out' : 'Check In',
      literal_(user.name),
      Utilities.formatDate(now, ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd'),
      now
    ]);
    SpreadsheetApp.flush();
  } catch (err) {
    // Check whether the append actually reached the sheet before rolling back.
    // If its outcome cannot be verified, stop and require manual review.
    let recorded;
    try {
      const last = log.getLastRow();
      recorded = last > 1 && log.getRange(2, 1, last - 1, 1)
        .createTextFinder(id).matchEntireCell(true).findNext() !== null;
      if (!recorded) {
        qtyCell.setValue(oldQty);
        if (checkout) usedCell.setValue(oldUsed);
        SpreadsheetApp.flush();
      }
    } catch (_) {
      throw new Error('Transaction outcome uncertain. Review Inventory and Transactions before retrying.');
    }
    if (!recorded) throw new Error('Transaction was not saved. Stock was restored.');
  }

  return { ok: true, id, barcode: actualBarcode, qty: nextQty };
}

// 6. ADMINISTRATOR — ADD OR EDIT AN INVENTORY ITEM
function saveItem_(ss, user, req) {
  const sheet = tab_(ss, 'Inventory');
  const item = req.item;
  if (!item || typeof item !== 'object') throw new Error('Item details required.');

  const name = requiredText_(item.name, 'Item name');
  const cat = requiredText_(item.cat, 'Category');
  const loc = requiredText_(item.loc, 'Location');
  const barcode = requiredText_(item.barcode, 'Barcode');
  const par = wholeNumber_(item.par, 'Par level', 0);
  const row = inventoryRow_(sheet, barcode, true);

  if (req.mode === 'edit') {
    if (!row) throw new Error('Item not found.');
    // Edit metadata only. Check In/Out handles quantity and transaction history.
    sheet.getRange(row, 1, 1, 3).setValues([[literal_(name), literal_(cat), literal_(loc)]]);
    sheet.getRange(row, 5).setValue(par);
  } else if (req.mode === 'add') {
    if (row) throw new Error('Barcode is already assigned.');
    // Add items at zero; use Check In to record initial stock.
    sheet.appendRow([literal_(name), literal_(cat), literal_(loc), 0, par, 0, literal_(barcode)]);
  } else {
    throw new Error('Mode must be add or edit.');
  }
  SpreadsheetApp.flush();
  return { ok: true, barcode };
}

// 7. SHEET VALIDATION AND SHARED HELPERS
function verifySetup() {
  // Run from the Apps Script editor. Read-only; no stock or PIN changes.
  const ss = SpreadsheetApp.openById(CONFIG.spreadsheetId);
  Object.keys(CONFIG.tabs).forEach(name => tab_(ss, name));
  console.log('Verified Inventory, Users and Transactions in ' + ss.getName());
}

function tab_(ss, name) {
  const sheet = ss.getSheetByName(name);
  if (!sheet) throw new Error('Missing tab: ' + name);
  const expected = CONFIG.tabs[name];
  const actual = sheet.getRange(1, 1, 1, expected.length).getDisplayValues()[0];
  if (expected.some((header, index) => actual[index].trim() !== header)) {
    throw new Error('Unexpected headers in ' + name + '. Expected: ' + expected.join(', '));
  }
  return sheet;
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function wholeNumber_(value, label, min) {
  const valid = typeof value === 'number' ||
    (typeof value === 'string' && /^\d+$/.test(value.trim()));
  const n = Number(value);
  if (!valid || !Number.isSafeInteger(n) || n < min) {
    throw new Error(label + ' must be a whole number of at least ' + min + '.');
  }
  return n;
}

function numericOrNull_(value) {
  if (String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function requiredText_(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 200) {
    throw new Error(label + ' is required (maximum 200 characters).');
  }
  return value.trim();
}

function literal_(value) {
  // Prevent text supplied by users from being interpreted as formulas.
  return /^[=+\-@]/.test(value) ? "'" + value : value;
}

function json_(value) {
  return ContentService.createTextOutput(JSON.stringify(value))
    .setMimeType(ContentService.MimeType.JSON);
}
