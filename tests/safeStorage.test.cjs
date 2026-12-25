const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  SAFE_STORAGE_PREFIX,
  SafeStorageError,
  WIN_DPAPI_PS_ARGS,
  WIN_DPAPI_PS_SCRIPT,
  defaultRunCommand,
  decryptStoredToken,
  isSafeStorageValue,
  resetSafeStorageKeyCache,
} = require('../out/safeStorage.js');

const ECHO_STDIN_SCRIPT =
  'process.stdin.setEncoding("utf8");let b="";process.stdin.on("data",c=>b+=c);process.stdin.on("end",()=>process.stdout.write(b));';

const TEST_KEY = crypto.randomBytes(32);
const DB_PATH = 'C:\\Users\\test\\AppData\\Roaming\\Cursor\\User\\globalStorage\\state.vscdb';
const LOCAL_STATE = JSON.stringify({
  os_crypt: {
    encrypted_key: Buffer.concat([Buffer.from('DPAPI'), Buffer.from('fake-dpapi-blob')]).toString('base64'),
  },
});

function buildWindowsBlob(plaintext, key = TEST_KEY) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([Buffer.from('v10'), nonce, ciphertext, tag]);
  return `${SAFE_STORAGE_PREFIX}${payload.toString('base64')}`;
}

function mockRunner(key = TEST_KEY) {
  let dpapiCalls = 0;
  let stdinSeen = '';
  const runCommand = async (_cmd, _args, _timeout, stdin) => {
    stdinSeen = stdin || '';
    dpapiCalls += 1;
    return Buffer.from(key).toString('base64');
  };
  const readFile = () => LOCAL_STATE;
  return { runCommand, readFile, get dpapiCalls() { return dpapiCalls; }, get stdinSeen() { return stdinSeen; } };
}

test('defaultRunCommand pipes stdin to a real child process', async () => {
  const out = await defaultRunCommand(process.execPath, ['-e', ECHO_STDIN_SCRIPT], 5000, 'PING123');
  assert.equal(out, 'PING123');
});

test('defaultRunCommand closes stdin when stdin is undefined', async () => {
  const out = await defaultRunCommand(process.execPath, ['-e', ECHO_STDIN_SCRIPT], 5000, undefined);
  assert.equal(out, '');
});

test('defaultRunCommand reports timed out when the child hangs', async () => {
  await assert.rejects(
    () => defaultRunCommand(process.execPath, ['-e', 'setInterval(()=>{},2000);'], 300, undefined),
    (err) => {
      assert.match(err.message, /timed out/);
      return true;
    },
  );
});

test('Windows DPAPI PowerShell script reads stdin via Console.In, not $input', () => {
  assert.match(WIN_DPAPI_PS_SCRIPT, /\[Console\]::In\.ReadToEnd\(\)\.Trim\(\)/);
  assert.doesNotMatch(WIN_DPAPI_PS_SCRIPT, /\$input/);
  assert.match(WIN_DPAPI_PS_SCRIPT, /IsNullOrEmpty\(\$stdinB64\)/);
  assert.match(WIN_DPAPI_PS_SCRIPT, /dpapiBlob\.Length -eq 0/);
  assert.match(WIN_DPAPI_PS_SCRIPT, /DataProtectionScope\]::CurrentUser/);
  assert.ok(WIN_DPAPI_PS_ARGS.includes('-NoProfile'));
});

test('non-DPAPI encrypted_key prefix yields a clear SafeStorageError', async () => {
  resetSafeStorageKeyCache();
  const localState = JSON.stringify({
    os_crypt: {
      encrypted_key: Buffer.from('APPBnot-dpapi').toString('base64'),
      app_bound_encrypted_key: 'present',
    },
  });
  await assert.rejects(
    () => decryptStoredToken(buildWindowsBlob('x'), {
      dbPath: DB_PATH,
      platform: 'win32',
      runCommand: async () => { throw new Error('DPAPI should not run'); },
      readFile: () => localState,
    }),
    (err) => {
      assert.ok(err instanceof SafeStorageError);
      assert.match(err.message, /prefix is "APPBnot-/);
      assert.match(err.message, /app_bound_encrypted_key/);
      return true;
    },
  );
});

test('empty DPAPI protected blob is rejected before PowerShell runs', async () => {
  resetSafeStorageKeyCache();
  const localState = JSON.stringify({
    os_crypt: { encrypted_key: Buffer.from('DPAPI').toString('base64') },
  });
  await assert.rejects(
    () => decryptStoredToken(buildWindowsBlob('token'), {
      dbPath: DB_PATH,
      platform: 'win32',
      runCommand: async () => {
        throw new Error('PowerShell must not run');
      },
      readFile: () => localState,
    }),
    /empty protected blob/,
  );
});

test('AES-256-GCM failures include payload size in the error', async () => {
  resetSafeStorageKeyCache();
  const mock = mockRunner();
  const short = `${SAFE_STORAGE_PREFIX}${Buffer.from('v10short').toString('base64')}`;
  await assert.rejects(
    () => decryptStoredToken(short, {
      dbPath: DB_PATH,
      platform: 'win32',
      runCommand: mock.runCommand,
      readFile: mock.readFile,
    }),
    (err) => {
      assert.ok(err instanceof SafeStorageError);
      assert.match(err.message, /v10/);
      assert.match(err.message, /too short|payload/);
      return true;
    },
  );
});

test('plaintext JWT passes through without the safe-storage prefix', async () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.payload.signature';
  assert.equal(isSafeStorageValue(jwt), false);
  const plain = await decryptStoredToken(jwt, { dbPath: DB_PATH });
  assert.equal(plain, jwt);
});

test('windows v10 AES-256-GCM round-trip with mocked DPAPI', async () => {
  resetSafeStorageKeyCache();
  const mock = mockRunner();
  const token = 'eyJ.test.jwt';
  const encrypted = buildWindowsBlob(token);
  const decrypted = await decryptStoredToken(encrypted, {
    dbPath: DB_PATH,
    platform: 'win32',
    runCommand: async (cmd, args, _timeout, stdin) => {
      assert.equal(cmd, 'powershell.exe');
      assert.deepEqual(args, [...WIN_DPAPI_PS_ARGS]);
      return mock.runCommand(cmd, args, _timeout, stdin);
    },
    readFile: mock.readFile,
  });
  assert.equal(decrypted, token);
  assert.equal(mock.dpapiCalls, 1);
  assert.equal(mock.stdinSeen, Buffer.from('fake-dpapi-blob').toString('base64'));
});

test('reuses cached AES key across decrypt calls', async () => {
  resetSafeStorageKeyCache();
  const mock = mockRunner();
  const opts = { dbPath: DB_PATH, platform: 'win32', runCommand: mock.runCommand, readFile: mock.readFile };
  await decryptStoredToken(buildWindowsBlob('one'), opts);
  await decryptStoredToken(buildWindowsBlob('two'), opts);
  assert.equal(mock.dpapiCalls, 1);
});

test('truncated ciphertext throws SafeStorageError', async () => {
  resetSafeStorageKeyCache();
  const mock = mockRunner();
  const bad = `${SAFE_STORAGE_PREFIX}${Buffer.from('v10').toString('base64')}`;
  await assert.rejects(
    () => decryptStoredToken(bad, { dbPath: DB_PATH, platform: 'win32', runCommand: mock.runCommand, readFile: mock.readFile }),
    SafeStorageError,
  );
});

test('bad GCM tag fails and clears the key cache for retry', async () => {
  resetSafeStorageKeyCache();
  const mock = mockRunner();
  const blob = buildWindowsBlob('good');
  const broken = Buffer.from(blob.slice(SAFE_STORAGE_PREFIX.length), 'base64');
  broken[broken.length - 1] ^= 0xff;
  const brokenValue = `${SAFE_STORAGE_PREFIX}${broken.toString('base64')}`;
  const opts = { dbPath: DB_PATH, platform: 'win32', runCommand: mock.runCommand, readFile: mock.readFile };
  await assert.rejects(() => decryptStoredToken(brokenValue, opts), SafeStorageError);
  await decryptStoredToken(blob, opts);
  assert.equal(mock.dpapiCalls, 2);
});

test('macOS v10 AES-128-CBC round-trip with mocked keychain password', async () => {
  resetSafeStorageKeyCache();
  const password = 'test-mac-keychain-password';
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const iv = Buffer.alloc(16, ' ');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  const ciphertext = Buffer.concat([cipher.update('mac-jwt', 'utf8'), cipher.final()]);
  const payload = Buffer.concat([Buffer.from('v10'), ciphertext]);
  const encrypted = `${SAFE_STORAGE_PREFIX}${payload.toString('base64')}`;
  const runCommand = async (cmd, args) => {
    assert.equal(cmd, 'security');
    assert.deepEqual(args.slice(0, 4), ['find-generic-password', '-s', 'Cursor Safe Storage', '-a']);
    return `${password}\n`;
  };
  const plain = await decryptStoredToken(encrypted, {
    dbPath: DB_PATH,
    platform: 'darwin',
    runCommand,
    readFile: () => '{}',
  });
  assert.equal(plain, 'mac-jwt');
});