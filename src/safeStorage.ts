import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { ExecFileException, execFile } from "child_process";

export const SAFE_STORAGE_PREFIX = "cursor-safe-storage:v1:";

const APP_NAME = "Cursor";
const KEYCHAIN_SERVICE = `${APP_NAME} Safe Storage`;
const KEYCHAIN_ACCOUNT = `${APP_NAME} Key`;
const CBC_SALT = "saltysalt";
const CBC_IV = Buffer.alloc(16, " ");
const GCM_NONCE_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const DPAPI_PREFIX = "DPAPI";
const KEY_COMMAND_TIMEOUT_MS = 60_000;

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

  const cacheKey = `${platform}:${version}:${opts.dbPath}`;
  let keyPromise = keyCache.get(cacheKey);
  if (!keyPromise) {
    log(`Access token is encrypted (${version}); obtaining decryption key`);
    keyPromise = getKey(platform, version, opts.dbPath, runCommand, readFile);
    keyCache.set(cacheKey, keyPromise);
  }
  const key = await keyPromise;

  try {
    const plain = decryptWithKey(key, payload);
    log("Access token decrypted");
    return plain;
  } catch (err) {
    keyCache.delete(cacheKey);
    throw new SafeStorageError(`Could not decrypt the access token: ${(err as Error).message}`);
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

const WIN_DPAPI_PS_SCRIPT =
  "$ErrorActionPreference='Stop';" +
  "Add-Type -AssemblyName System.Security;" +
  "$input=[Console]::In.ReadToEnd().Trim();" +
  "$b=[Convert]::FromBase64String($input);" +
  "$k=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);" +
  "[Console]::Out.Write([Convert]::ToBase64String($k))";

async function getWindowsKey(
  dbPath: string,
  runCommand: RunCommand,
  readFile: (p: string) => string,
): Promise<Buffer> {
  const localStatePath = path.join(path.dirname(dbPath), "..", "..", "Local State");

  let encryptedKeyB64: unknown;
  try {
    const localState = JSON.parse(readFile(localStatePath));
    encryptedKeyB64 = localState?.os_crypt?.encrypted_key;
  } catch (err) {
    throw new SafeStorageError(`Could not read Local State file: ${(err as Error).message}`);
  }
  if (typeof encryptedKeyB64 !== "string" || encryptedKeyB64.length === 0) {
    throw new SafeStorageError("Local State has no os_crypt.encrypted_key");
  }

  const encryptedKey = Buffer.from(encryptedKeyB64, "base64");
  if (encryptedKey.subarray(0, DPAPI_PREFIX.length).toString("latin1") !== DPAPI_PREFIX) {
    throw new SafeStorageError("os_crypt.encrypted_key is not DPAPI-protected");
  }
  const dpapiBlobB64 = encryptedKey.subarray(DPAPI_PREFIX.length).toString("base64");

  let keyB64: string;
  try {
    keyB64 = await runCommand(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", WIN_DPAPI_PS_SCRIPT],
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

function decryptWithKey(key: CipherKey, payload: Buffer): string {
  if (key.kind === "cbc") {
    const decipher = crypto.createDecipheriv("aes-128-cbc", key.key, CBC_IV);
    return Buffer.concat([decipher.update(payload), decipher.final()]).toString("utf8");
  }

  if (payload.length < GCM_NONCE_LENGTH + GCM_TAG_LENGTH) {
    throw new Error("ciphertext is too short");
  }
  const nonce = payload.subarray(0, GCM_NONCE_LENGTH);
  const tag = payload.subarray(payload.length - GCM_TAG_LENGTH);
  const ciphertext = payload.subarray(GCM_NONCE_LENGTH, payload.length - GCM_TAG_LENGTH);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key.key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

const defaultRunCommand: RunCommand = (command, args, timeoutMs, stdin) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { encoding: "utf8", timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as ExecFileException;
          const status = e.killed
            ? "timed out"
            : e.code === "ENOENT"
              ? "not found"
              : `exited with code ${String(e.code)}`;
          const detail = stderr?.trim();
          reject(new Error(`${command} ${status}${detail ? `: ${detail}` : ""}`));
          return;
        }
        resolve(stdout);
      },
    );
    if (stdin !== undefined) {
      child.stdin?.write(stdin);
    }
    child.stdin?.end();
  });