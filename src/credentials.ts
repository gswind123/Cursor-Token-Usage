import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { readItemValues } from "./sqlite";
import {
  decryptStoredToken,
  isSafeStorageValue,
  resetSafeStorageKeyCache,
} from "./safeStorage";

const log = vscode.window.createOutputChannel("Cursor Token Usage - Credentials");
const MAX_JSON_FILE_SIZE = 10 * 1024 * 1024;

export type UserIdSource = "sentry" | "scopedProfile" | "signUpId" | null;
export type DecryptOutcome =
  | "notAttempted"
  | "missing"
  | "plain"
  | "decrypted"
  | "failed";

/** How accessToken is stored in state.vscdb (from actual DB bytes, not encryption-at-rest flags). */
export type AccessTokenStorageKind = "unknown" | "missing" | "plaintext" | "safeStorage";

export interface CredentialDiagnostics {
  autoReadEnabled: boolean;
  accessTokenStorage: AccessTokenStorageKind;
  decryptOutcome: DecryptOutcome;
  decryptError: string | null;
  userIdSource: UserIdSource;
}

export function isCredentialDiagnosticPairConsistent(diag: CredentialDiagnostics): boolean {
  switch (diag.accessTokenStorage) {
    case "unknown":
      return diag.decryptOutcome === "notAttempted";
    case "missing":
      return diag.decryptOutcome === "missing";
    case "plaintext":
      return diag.decryptOutcome === "plain";
    case "safeStorage":
      return diag.decryptOutcome === "decrypted" || diag.decryptOutcome === "failed";
    default:
      return false;
  }
}

let cachedUserId: string | null = null;
let cachedUserIdSource: UserIdSource = null;
let tokenCache: {
  token: string;
  stamp: number;
  decryptOutcome: DecryptOutcome;
  accessTokenStorage: AccessTokenStorageKind;
  decryptError: string | null;
} | null = null;
let autoReadEnabled = false;

const DB_KEYS = [
  "cursorAuth/accessToken",
  "cursorAuth/cachedSignUpId",
  "cursorAuth/cachedScopedProfile",
] as const;

let dbCache: { path: string; stamp: number; values: Record<string, string> } | null = null;

let lastDiagnostics: CredentialDiagnostics = {
  autoReadEnabled: false,
  accessTokenStorage: "unknown",
  decryptOutcome: "notAttempted",
  decryptError: null,
  userIdSource: null,
};

export function getCredentialDiagnostics(): CredentialDiagnostics {
  return {
    ...lastDiagnostics,
    autoReadEnabled: isAutoReadEnabled(),
  };
}

export function setAutoReadEnabled(enabled: boolean): void {
  autoReadEnabled = enabled;
  lastDiagnostics.autoReadEnabled = enabled;
  if (!enabled) {
    cachedUserId = null;
    cachedUserIdSource = null;
    tokenCache = null;
    dbCache = null;
    resetDecryptDiagnostics();
  }
}

export function isAutoReadEnabled(): boolean {
  return autoReadEnabled;
}

/** Clears in-memory caches only; keeps the last decrypt diagnostics for troubleshooting. */
export function clearCachedToken(): void {
  cachedUserId = null;
  cachedUserIdSource = null;
  tokenCache = null;
  dbCache = null;
  resetSafeStorageKeyCache();
}

/** Re-read local session files and database when auto-read is enabled (updates diagnostics). */
export async function refreshAutoCredentials(): Promise<CredentialDiagnostics> {
  if (!isAutoReadEnabled()) {
    return getCredentialDiagnostics();
  }
  await Promise.all([getUserId(), getAccessToken()]);
  return getCredentialDiagnostics();
}

function resetDecryptDiagnostics(): void {
  lastDiagnostics.accessTokenStorage = "unknown";
  lastDiagnostics.decryptOutcome = "notAttempted";
  lastDiagnostics.decryptError = null;
}

export function getDbPath(): string {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "Cursor", "User", "globalStorage", "state.vscdb");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  }
  return path.join(home, ".config", "Cursor", "User", "globalStorage", "state.vscdb");
}

export async function getUserId(): Promise<string | null> {
  if (cachedUserId) {
    lastDiagnostics.userIdSource = cachedUserIdSource;
    return cachedUserId;
  }

  for (const p of getStoragePaths()) {
    try {
      const userId = await findUserIdInFile(p);
      if (userId) {
        cachedUserId = userId;
        cachedUserIdSource = "sentry";
        lastDiagnostics.userIdSource = "sentry";
        return userId;
      }
    } catch (err) {
      log.appendLine(`读取 ${p} 失败: ${err}`);
    }
  }

  const dbPath = getDbPath();
  if (fs.existsSync(dbPath)) {
    const profileRaw = await queryDb(dbPath, "cursorAuth/cachedScopedProfile");
    if (profileRaw) {
      const fromProfile = parseScopedProfileUserId(profileRaw);
      if (fromProfile) {
        cachedUserId = fromProfile;
        cachedUserIdSource = "scopedProfile";
        lastDiagnostics.userIdSource = "scopedProfile";
        return fromProfile;
      }
    }

    const signUpRaw = await queryDb(dbPath, "cursorAuth/cachedSignUpId");
    const fromSignUp = signUpRaw ? extractUserId(signUpRaw) : null;
    if (fromSignUp) {
      cachedUserId = fromSignUp;
      cachedUserIdSource = "signUpId";
      lastDiagnostics.userIdSource = "signUpId";
      return fromSignUp;
    }
  }

  lastDiagnostics.userIdSource = null;
  return null;
}

export async function getAccessToken(): Promise<string | null> {
  const dbPath = getDbPath();
  if (!fs.existsSync(dbPath)) {
    log.appendLine(`数据库不存在: ${dbPath}`);
    lastDiagnostics.decryptOutcome = "missing";
    lastDiagnostics.accessTokenStorage = "missing";
    return null;
  }

  const stamp = dbStamp(dbPath);
  if (tokenCache && tokenCache.stamp === stamp) {
    lastDiagnostics.decryptOutcome = tokenCache.decryptOutcome;
    lastDiagnostics.accessTokenStorage = tokenCache.accessTokenStorage;
    lastDiagnostics.decryptError = tokenCache.decryptError;
    return tokenCache.token;
  }

  tokenCache = null;
  resetSafeStorageKeyCache();

  const raw = await queryDb(dbPath, "cursorAuth/accessToken");
  if (!raw) {
    log.appendLine("数据库中未找到 cursorAuth/accessToken");
    lastDiagnostics.decryptOutcome = "missing";
    lastDiagnostics.accessTokenStorage = "missing";
    return null;
  }

  if (!isSafeStorageValue(raw)) {
    lastDiagnostics.accessTokenStorage = "plaintext";
    lastDiagnostics.decryptOutcome = "plain";
    lastDiagnostics.decryptError = null;
    tokenCache = {
      token: raw,
      stamp,
      decryptOutcome: "plain",
      accessTokenStorage: "plaintext",
      decryptError: null,
    };
    return raw;
  }

  lastDiagnostics.accessTokenStorage = "safeStorage";

  try {
    const plain = await decryptStoredToken(raw, {
      dbPath,
      log: (message) => log.appendLine(message),
    });
    lastDiagnostics.decryptOutcome = "decrypted";
    lastDiagnostics.decryptError = null;
    tokenCache = {
      token: plain,
      stamp,
      decryptOutcome: "decrypted",
      accessTokenStorage: "safeStorage",
      decryptError: null,
    };
    return plain;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.appendLine(`解密 accessToken 失败: ${reason}`);
    lastDiagnostics.decryptOutcome = "failed";
    lastDiagnostics.decryptError = reason;
    tokenCache = null;
    return null;
  }
}

function parseScopedProfileUserId(raw: string): string | null {
  try {
    const data = JSON.parse(raw) as { authId?: unknown };
    if (typeof data.authId === "string") {
      return extractUserId(data.authId);
    }
  } catch {
    /* fall through */
  }
  return null;
}

function getStoragePaths(): string[] {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  const base =
    process.platform === "win32"
      ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Cursor")
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support", "Cursor")
        : path.join(home, ".config", "Cursor");
  return [
    path.join(base, "sentry", "scope_v3.json"),
    path.join(base, "sentry", "session.json"),
    path.join(base, "User", "globalStorage", "storage.json"),
  ];
}

async function findUserIdInFile(filePath: string): Promise<string | null> {
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (stat.size > MAX_JSON_FILE_SIZE) return null;
  const content = fs.readFileSync(filePath, "utf8");
  try {
    const data = JSON.parse(content);
    if (data.scope?.user?.id) {
      const uid = extractUserId(data.scope.user.id);
      if (uid) return uid;
    }
    if (data.did) {
      const uid = extractUserId(data.did);
      if (uid) return uid;
    }
  } catch {
    /* fall through */
  }
  const match = content.match(/user_[a-zA-Z0-9]{20,}/);
  return match ? extractUserId(match[0]) : null;
}

function extractUserId(oauthId: string): string | null {
  if (!oauthId) return null;
  if (oauthId.includes("|")) {
    const part = oauthId.split("|").find((p) => p.startsWith("user_"));
    if (part) return part;
  }
  return oauthId.startsWith("user_") ? oauthId : null;
}

function dbStamp(dbPath: string): number {
  const walPath = `${dbPath}-wal`;
  let stamp = fs.statSync(dbPath).mtimeMs;
  if (fs.existsSync(walPath)) stamp += fs.statSync(walPath).mtimeMs;
  return stamp;
}

async function queryDb(dbPath: string, key: string): Promise<string | null> {
  try {
    const stamp = dbStamp(dbPath);
    if (!dbCache || dbCache.path !== dbPath || dbCache.stamp !== stamp) {
      dbCache = { path: dbPath, stamp, values: readItemValues(dbPath, DB_KEYS) };
    }
    const value = dbCache.values[key];
    return value ? value : null;
  } catch (err) {
    log.appendLine(`无法查询数据库 key=${key}: ${err}`);
    return null;
  }
}