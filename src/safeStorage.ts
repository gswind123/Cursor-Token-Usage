import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";

export const SAFE_STORAGE_PREFIX = "cursor-safe-storage:v1:";

const APP_NAME = "Cursor";
const KEYCHAIN_SERVICE = `${APP_NAME} Safe Storage`;
const KEYCHAIN_ACCOUNT = `${APP_NAME} Key`;
const CBC_SALT = "saltysalt";
const CBC_IV = Buffer.alloc(16, " ");
const GCM_NONCE_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const DPAPI_PREFIX = "DPAPI";
const KEY_COMMAND_TIMEOUT_MS = 15_000;

export class SafeStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeStorageError";
  }
}

export type RunCommand = (
  command: string,
  args: string[],
  timeoutMs: number,
  stdin?: string,
) => Promise<string>;

export interface DecryptOptions {
  dbPath: string;
  platform?: NodeJS.Platform;
  runCommand?: RunCommand;
  readFile?: (p: string) => string;
  log?: (message: string) => void;
}

type CipherKey =
  | { kind: "cbc"; key: Buffer }
  | { kind: "gcm"; key: Buffer };

const keyCache = new Map<string, Promise<CipherKey>>();

export function resetSafeStorageKeyCache(): void {
  keyCache.clear();
}

function localStateFingerprint(dbPath: string): string {
  const localStatePath = path.join(path.dirname(dbPath), "..", "..", "Local State");
  try {
    const st = fs.statSync(localStatePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function buildKeyCacheKey(platform: NodeJS.Platform, version: string, dbPath: string): string {
  if (platform === "win32") {
    return `${platform}:${version}:${dbPath}:${localStateFingerprint(dbPath)}`;
  }
  return `${platform}:${version}:${dbPath}`;
}

export function isSafeStorageValue(value: string): boolean {
  return value.startsWith(SAFE_STORAGE_PREFIX);
}

export async function decryptStoredToken(value: string, opts: DecryptOptions): Promise<string> {
  if (!isSafeStorageValue(value)) {
    return value;
  }

  const platform = opts.platform ?? process.platform;
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const readFile = opts.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
  const log = opts.log ?? (() => undefined);

  const blob = Buffer.from(value.slice(SAFE_STORAGE_PREFIX.length), "base64");
  if (blob.length <= 3) {
    throw new SafeStorageError("Encrypted access token is empty or truncated");
  }
  const version = blob.subarray(0, 3).toString("latin1");
  const payload = blob.subarray(3);

  const cacheKey = buildKeyCacheKey(platform, version, opts.dbPath);
  let keyPromise = keyCache.get(cacheKey);
  if (!keyPromise) {
    log(`Access token is encrypted (${version}); obtaining decryption key`);
    keyPromise = getKey(platform, version, opts.dbPath, runCommand, readFile);
    keyCache.set(cacheKey, keyPromise);
  }
  const key = await keyPromise;

  try {
    const plain = decryptWithKey(key, payload, version);
    log("Access token decrypted");
    return plain;
  } catch (err) {
    keyCache.delete(cacheKey);
    throw new SafeStorageError(
      `Could not decrypt the access token (${version}, ${payload.length} byte payload): ${(err as Error).message}`,
    );
  }
}

async function getKey(
  platform: NodeJS.Platform,
  version: string,
  dbPath: string,
  runCommand: RunCommand,
  readFile: (p: string) => string,
): Promise<CipherKey> {
  switch (platform) {
    case "darwin":
      requireVersion(version, ["v10"], platform);
      return { kind: "cbc", key: await getMacKey(runCommand) };
    case "win32":
      requireVersion(version, ["v10"], platform);
      return { kind: "gcm", key: await getWindowsKey(dbPath, runCommand, readFile) };
    default:
      requireVersion(version, ["v10", "v11"], platform);
      if (version === "v10") {
        return { kind: "cbc", key: deriveCbcKey("peanuts", 1) };
      }
      return {
        kind: "cbc",
        key: deriveCbcKey(await getLinuxKeyringPassword(runCommand), 1),
      };
  }
}

function requireVersion(version: string, supported: string[], platform: NodeJS.Platform): void {
  if (!supported.includes(version)) {
    throw new SafeStorageError(`Unsupported encrypted token format "${version}" on ${platform}`);
  }
}

async function getMacKey(runCommand: RunCommand): Promise<Buffer> {
  let password: string;
  try {
    password = (
      await runCommand(
        "security",
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
        KEY_COMMAND_TIMEOUT_MS,
      )
    ).trim();
  } catch (err) {
    throw new SafeStorageError(
      `Could not read "${KEYCHAIN_SERVICE}" from the macOS Keychain. ` +
        `Allow access when macOS asks, then reload the window. (${(err as Error).message})`,
    );
  }
  if (!password) {
    throw new SafeStorageError(`"${KEYCHAIN_SERVICE}" Keychain item is empty`);
  }
  return deriveCbcKey(password, 1003);
}

/** PowerShell 5.1 script: read DPAPI blob from stdin (never use $input — reserved pipeline enumerator). */
export const WIN_DPAPI_PS_SCRIPT =
  "$ErrorActionPreference='Stop';" +
  "Add-Type -AssemblyName System.Security;" +
  "$stdinB64=[Console]::In.ReadToEnd().Trim();" +
  "if([string]::IsNullOrEmpty($stdinB64)){throw 'DPAPI base64 stdin is empty'};" +
  "$dpapiBlob=[Convert]::FromBase64String($stdinB64);" +
  "if($dpapiBlob.Length -eq 0){throw 'DPAPI blob decoded to 0 bytes'};" +
  "$k=[Security.Cryptography.ProtectedData]::Unprotect($dpapiBlob,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);" +
  "[Console]::Out.Write([Convert]::ToBase64String($k))";

export const WIN_DPAPI_PS_ARGS = ["-NoProfile", "-NonInteractive", "-Command", WIN_DPAPI_PS_SCRIPT] as const;

async function getWindowsKey(
  dbPath: string,
  runCommand: RunCommand,
  readFile: (p: string) => string,
): Promise<Buffer> {
  const localStatePath = path.join(path.dirname(dbPath), "..", "..", "Local State");

  let localState: Record<string, unknown>;
  try {
    localState = JSON.parse(readFile(localStatePath)) as Record<string, unknown>;
  } catch (err) {
    throw new SafeStorageError(`Could not read Local State file: ${(err as Error).message}`);
  }
  const osCrypt = (localState.os_crypt as Record<string, unknown> | undefined) || {};
  const encryptedKeyB64 = osCrypt.encrypted_key;
  if (typeof encryptedKeyB64 !== "string" || encryptedKeyB64.length === 0) {
    throw new SafeStorageError("Local State has no os_crypt.encrypted_key");
  }

  const encryptedKey = Buffer.from(encryptedKeyB64, "base64");
  if (encryptedKey.length < DPAPI_PREFIX.length) {
    throw new SafeStorageError(
      `os_crypt.encrypted_key decodes to only ${encryptedKey.length} bytes (too short for DPAPI header)`,
    );
  }
  const keyPrefix = encryptedKey.subarray(0, DPAPI_PREFIX.length).toString("latin1");
  if (keyPrefix !== DPAPI_PREFIX) {
    const preview = encryptedKey.subarray(0, Math.min(8, encryptedKey.length)).toString("latin1");
    const hasAppBound = typeof osCrypt.app_bound_encrypted_key === "string";
    throw new SafeStorageError(
      `os_crypt.encrypted_key prefix is "${preview}" (${encryptedKey.length} bytes decoded), expected "DPAPI".` +
        (hasAppBound
          ? " Local State also has app_bound_encrypted_key (APPB); this build only supports classic DPAPI encrypted_key."
          : ""),
    );
  }
  const dpapiBlob = encryptedKey.subarray(DPAPI_PREFIX.length);
  if (dpapiBlob.length === 0) {
    throw new SafeStorageError("os_crypt.encrypted_key has DPAPI prefix but an empty protected blob");
  }
  const dpapiBlobB64 = dpapiBlob.toString("base64");

  let keyB64: string;
  try {
    keyB64 = await runCommand(
      "powershell.exe",
      [...WIN_DPAPI_PS_ARGS],
      KEY_COMMAND_TIMEOUT_MS,
      dpapiBlobB64,
    );
  } catch (err) {
    throw new SafeStorageError(
      `Could not unprotect the encryption key with DPAPI: ${(err as Error).message}`,
    );
  }
  const key = Buffer.from(keyB64.trim(), "base64");
  if (key.length !== 32) {
    throw new SafeStorageError(`DPAPI returned a ${key.length}-byte key, expected 32`);
  }
  return key;
}

async function getLinuxKeyringPassword(runCommand: RunCommand): Promise<string> {
  const errors: string[] = [];
  for (const application of [APP_NAME, APP_NAME.toLowerCase()]) {
    try {
      const password = (
        await runCommand("secret-tool", ["lookup", "application", application], KEY_COMMAND_TIMEOUT_MS)
      ).trim();
      if (password) return password;
      errors.push(`application=${application}: not found`);
    } catch (err) {
      errors.push(`application=${application}: ${(err as Error).message}`);
    }
  }
  throw new SafeStorageError(
    `Could not read Cursor password from the Secret Service keyring (needs secret-tool). ${errors.join("; ")}`,
  );
}

function deriveCbcKey(password: string, iterations: number): Buffer {
  return crypto.pbkdf2Sync(password, CBC_SALT, iterations, 16, "sha1");
}

function decryptWithKey(key: CipherKey, payload: Buffer, version: string): string {
  if (key.kind === "cbc") {
    try {
      const decipher = crypto.createDecipheriv("aes-128-cbc", key.key, CBC_IV);
      return Buffer.concat([decipher.update(payload), decipher.final()]).toString("utf8");
    } catch (err) {
      throw new Error(`AES-128-CBC decrypt failed for ${version}: ${(err as Error).message}`);
    }
  }

  if (payload.length < GCM_NONCE_LENGTH + GCM_TAG_LENGTH) {
    throw new Error(
      `AES-256-GCM payload is too short (${payload.length} bytes; need nonce ${GCM_NONCE_LENGTH} + tag ${GCM_TAG_LENGTH})`,
    );
  }
  const nonce = payload.subarray(0, GCM_NONCE_LENGTH);
  const tag = payload.subarray(payload.length - GCM_TAG_LENGTH);
  const ciphertext = payload.subarray(GCM_NONCE_LENGTH, payload.length - GCM_TAG_LENGTH);
  if (ciphertext.length === 0) {
    throw new Error("AES-256-GCM ciphertext is empty after splitting nonce and auth tag");
  }
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key.key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch (err) {
    throw new Error(
      `AES-256-GCM decrypt failed (${version}, ciphertext ${ciphertext.length} bytes): ${(err as Error).message}`,
    );
  }
}

export const defaultRunCommand: RunCommand = (command, args, timeoutMs, stdin) =>
  new Promise((resolve, reject) => {
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.stdin?.on("error", () => {
      /* Child may exit before stdin drain; ignore EPIPE. */
    });

    if (stdin !== undefined) {
      child.stdin?.write(stdin);
    }
    child.stdin?.end();

    child.on("error", (err) => {
      clearTimeout(timer);
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        reject(new Error(`${command} not found`));
        return;
      }
      reject(new Error(`${command} failed: ${err.message}`));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${command} timed out`));
        return;
      }
      if (code !== 0) {
        const detail = stderr.trim();
        reject(new Error(`${command} exited with code ${String(code)}${detail ? `: ${detail}` : ""}`));
        return;
      }
      resolve(stdout);
    });
  });