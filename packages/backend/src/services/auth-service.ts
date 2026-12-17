import crypto from "node:crypto";
import { config } from "../config.js";
import { logWarn } from "./logger.js";

/** In-memory set of active session tokens. Cleared on restart. */
const activeSessions = new Set<string>();

const SESSION_TOKEN_MAX = 10_000;

/**
 * Validate username/password against configured credentials.
 * Returns true if both match config.auth, false otherwise.
 */
export function validateCredentials(
  username: string,
  password: string,
): boolean {
  if (!config.auth.username || !config.auth.password) {
    logWarn("auth-service: validateCredentials called but auth not configured");
    return false;
  }
  return (
    username === config.auth.username && password === config.auth.password
  );
}

/**
 * Create a new session token and register it as active.
 * Returns the generated token string.
 */
export function createSessionToken(): string {
  const token = crypto.randomUUID();
  if (activeSessions.size >= SESSION_TOKEN_MAX) {
    // Evict oldest — in practice this should never happen with a single-user gate
    const first = activeSessions.values().next().value;
    if (first) activeSessions.delete(first);
  }
  activeSessions.add(token);
  return token;
}

/**
 * Check whether a session token is currently active.
 */
export function validateSessionToken(token: string): boolean {
  return activeSessions.has(token);
}

/**
 * Revoke a session token, making it no longer valid.
 */
export function revokeSessionToken(token: string): void {
  activeSessions.delete(token);
}

/**
 * Whether auth is configured (both username and password are set).
 * If false, the auth guard should skip all checks.
 */
export function isAuthConfigured(): boolean {
  return config.auth.username !== "" && config.auth.password !== "";
}
