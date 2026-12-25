const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const { SAFE_STORAGE_PREFIX } = require('../out/safeStorage.js');

const vscode = { window: { createOutputChannel: () => ({ appendLine() {} }) } };

function loadModule(name) {
  const exports = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'out', `${name}.js`), 'utf8'), {
    exports,
    require: (key) => {
      if (key === 'vscode') return vscode;
      if (key.startsWith('./')) return loadModule(key.slice(2));
      return require(key);
    },
    process,
    Date,
    Buffer,
    setTimeout,
    clearTimeout,
    __dirname: path.join(__dirname, '..', 'out'),
    __filename: `${name}.js`,
  }, { filename: `${name}.js` });
  return exports;
}

function loadCredentials() {
  return loadModule('credentials');
}

function tempCursorDb(rows) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cred-diag-'));
  const dbDir = path.join(root, '.config', 'Cursor', 'User', 'globalStorage');
  fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, 'state.vscdb');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  for (const [key, value] of rows) {
    db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(key, value);
  }
  db.close();
  return { root, dbPath };
}

function linuxSafeStorageValue(plaintext) {
  const iv = Buffer.alloc(16, ' ');
  const key = crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const payload = Buffer.concat([Buffer.from('v10'), ciphertext]);
  return `${SAFE_STORAGE_PREFIX}${payload.toString('base64')}`;
}

async function withHome(root, fn) {
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  try {
    return await fn();
  } finally {
    process.env.HOME = oldHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function assertDiag(creds, diag, storage, outcome) {
  assert.equal(diag.accessTokenStorage, storage);
  assert.equal(diag.decryptOutcome, outcome);
  assert.equal(creds.isCredentialDiagnosticPairConsistent(diag), true);
}

test('plaintext JWT in db reports No (plaintext) even when encryption-at-rest flag is true', async () => {
  const creds = loadCredentials();
  const { root } = tempCursorDb([
    ['cursorAuth/accessToken', 'eyJhbGci.test.plaintext'],
    ['cursor.storage.authTokenEncryptionAtRest', 'true'],
  ]);
  await withHome(root, async () => {
    creds.setAutoReadEnabled(true);
    creds.clearCachedToken();
    const token = await creds.getAccessToken();
    assert.equal(token, 'eyJhbGci.test.plaintext');
    assertDiag(creds, creds.getCredentialDiagnostics(), 'plaintext', 'plain');
  });
});

test('missing accessToken reports missing storage and outcome', async () => {
  const creds = loadCredentials();
  const { root } = tempCursorDb([['cursorAuth/cachedSignUpId', 'user_12345678901234567890']]);
  await withHome(root, async () => {
    creds.setAutoReadEnabled(true);
    const token = await creds.getAccessToken();
    assert.equal(token, null);
    assertDiag(creds, creds.getCredentialDiagnostics(), 'missing', 'missing');
  });
});

test('cursor-safe-storage value decrypts to decrypted pair on Linux', async () => {
  const creds = loadCredentials();
  const plain = 'eyJ.decrypted.jwt';
  const { root } = tempCursorDb([['cursorAuth/accessToken', linuxSafeStorageValue(plain)]]);
  await withHome(root, async () => {
    creds.setAutoReadEnabled(true);
    creds.clearCachedToken();
    const token = await creds.getAccessToken();
    assert.equal(token, plain);
    assertDiag(creds, creds.getCredentialDiagnostics(), 'safeStorage', 'decrypted');
  });
});

test('cursor-safe-storage decrypt failure reports failed pair', async () => {
  const creds = loadCredentials();
  let encrypted = linuxSafeStorageValue('eyJ.bad');
  const raw = Buffer.from(encrypted.slice(SAFE_STORAGE_PREFIX.length), 'base64');
  raw[raw.length - 1] ^= 0xff;
  encrypted = `${SAFE_STORAGE_PREFIX}${raw.toString('base64')}`;
  const { root } = tempCursorDb([['cursorAuth/accessToken', encrypted]]);
  await withHome(root, async () => {
    creds.setAutoReadEnabled(true);
    const token = await creds.getAccessToken();
    assert.equal(token, null);
    const diag = creds.getCredentialDiagnostics();
    assertDiag(creds, diag, 'safeStorage', 'failed');
    assert.ok(diag.decryptError);
  });
});

test('initial diagnostics are unknown until accessToken is read', () => {
  const creds = loadCredentials();
  creds.setAutoReadEnabled(true);
  assertDiag(creds, creds.getCredentialDiagnostics(), 'unknown', 'notAttempted');
});