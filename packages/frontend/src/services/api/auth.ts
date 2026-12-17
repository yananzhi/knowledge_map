import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export async function apiAuthStatus(
  transport: Transport = defaultTransport(),
): Promise<{ authenticated: boolean; authConfigured: boolean }> {
  return transport.request("auth:status", { _url: "/api/auth/status" }) as Promise<{ authenticated: boolean; authConfigured: boolean }>;
}

export async function apiAuthLogin(
  username: string,
  password: string,
  transport: Transport = defaultTransport(),
): Promise<{ ok: boolean; error?: string }> {
  return transport.request("auth:login", {
    _url: "/api/auth/login",
    _method: "POST",
    username,
    password,
  }) as Promise<{ ok: boolean; error?: string }>;
}

export async function apiAuthLogout(
  transport: Transport = defaultTransport(),
): Promise<void> {
  await transport.request("auth:logout", {
    _url: "/api/auth/logout",
    _method: "POST",
  });
}
