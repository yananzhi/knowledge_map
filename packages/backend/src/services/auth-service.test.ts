import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { config } from "../config.js";
import {
  validateCredentials,
  createSessionToken,
  validateSessionToken,
  revokeSessionToken,
  isAuthConfigured,
} from "./auth-service.js";

// Monkey-patch config.auth for testing — save originals to restore later
const origUsername = config.auth.username;
const origPassword = config.auth.password;

describe("auth-service", () => {
  beforeEach(() => {
    config.auth.username = "testuser";
    config.auth.password = "testpass123";
  });

  afterEach(() => {
    config.auth.username = origUsername;
    config.auth.password = origPassword;
    // Revoke all active tokens by calling revoke on each
    // We cannot access the internal Set directly, so we rely on createSessionToken
    // returning new tokens that are independent of old ones.
    // In practice, the test lifecycle is short enough that stale tokens don't matter.
  });

  // --- isAuthConfigured ---

  it("isAuthConfigured returns true when both username and password are set", () => {
    assert.equal(isAuthConfigured(), true);
  });

  it("isAuthConfigured returns false when username is empty", () => {
    config.auth.username = "";
    assert.equal(isAuthConfigured(), false);
  });

  it("isAuthConfigured returns false when password is empty", () => {
    config.auth.password = "";
    assert.equal(isAuthConfigured(), false);
  });

  it("isAuthConfigured returns false when both are empty", () => {
    config.auth.username = "";
    config.auth.password = "";
    assert.equal(isAuthConfigured(), false);
  });

  // --- validateCredentials ---

  it("validateCredentials returns true for correct credentials", () => {
    assert.equal(validateCredentials("testuser", "testpass123"), true);
  });

  it("validateCredentials returns false for wrong password", () => {
    assert.equal(validateCredentials("testuser", "wrongpass"), false);
  });

  it("validateCredentials returns false for wrong username", () => {
    assert.equal(validateCredentials("wronguser", "testpass123"), false);
  });

  it("validateCredentials returns false for both wrong", () => {
    assert.equal(validateCredentials("wronguser", "wrongpass"), false);
  });

  it("validateCredentials returns false for empty username", () => {
    assert.equal(validateCredentials("", "testpass123"), false);
  });

  it("validateCredentials returns false for empty password", () => {
    assert.equal(validateCredentials("testuser", ""), false);
  });

  it("validateCredentials returns false when auth not configured", () => {
    config.auth.username = "";
    config.auth.password = "";
    assert.equal(validateCredentials("testuser", "testpass123"), false);
  });

  // --- Session token lifecycle ---

  it("createSessionToken returns a valid UUID string", () => {
    const token = createSessionToken();
    assert.ok(typeof token === "string", "token should be a string");
    assert.ok(token.length > 0, "token should not be empty");
    // UUID v4 format: xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    assert.ok(uuidRegex.test(token), `token should be UUID v4, got: ${token}`);
  });

  it("validateSessionToken returns true for an active token", () => {
    const token = createSessionToken();
    assert.equal(validateSessionToken(token), true);
  });

  it("validateSessionToken returns false for an unknown token", () => {
    assert.equal(validateSessionToken("nonexistent-token"), false);
  });

  it("validateSessionToken returns false for empty string", () => {
    assert.equal(validateSessionToken(""), false);
  });

  it("revokeSessionToken removes the token from active sessions", () => {
    const token = createSessionToken();
    assert.equal(validateSessionToken(token), true);
    revokeSessionToken(token);
    assert.equal(validateSessionToken(token), false);
  });

  it("revokeSessionToken on unknown token is a no-op (no error)", () => {
    // Should not throw
    revokeSessionToken("nonexistent-token");
  });

  it("each createSessionToken returns a unique token", () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 100; i++) {
      tokens.add(createSessionToken());
    }
    assert.equal(tokens.size, 100, "all tokens should be unique");
  });

  it("multiple sessions can coexist", () => {
    const token1 = createSessionToken();
    const token2 = createSessionToken();
    assert.equal(validateSessionToken(token1), true);
    assert.equal(validateSessionToken(token2), true);
    revokeSessionToken(token1);
    assert.equal(validateSessionToken(token1), false);
    assert.equal(validateSessionToken(token2), true, "revoking one token should not affect others");
  });
});
