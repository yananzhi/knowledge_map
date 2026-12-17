import { useState, useEffect, useCallback } from "react";
import { useDeploymentMode } from "../contexts/DeploymentModeContext.js";

export type AuthState = "checking" | "authenticated" | "unauthenticated";

export function useAuth() {
  const deploymentMode = useDeploymentMode();
  const [authState, setAuthState] = useState<AuthState>("checking");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);

  // Desktop mode: skip auth entirely — single user, no login required.
  // This check runs synchronously; in desktop mode the ElectronTransport
  // is set up asynchronously by index.tsx, so calling defaultTransport()
  // here would fall back to HttpTransport (which doesn't work in Electron).
  // The backend IPC handler auth:status always returns authenticated=true,
  // but we don't even need to call it — desktop mode is inherently trusted.
  useEffect(() => {
    if (deploymentMode === "desktop") {
      setAuthState("authenticated");
      return;
    }

    // Server mode: check auth status on mount.
    // In server mode the HttpTransport is already synchronously available.
    let cancelled = false;
    // Defer import to avoid circular dep / race with transport init
    import("../services/api/index.js").then(({ apiAuthStatus, defaultTransport }) => {
      if (cancelled) return;
      return apiAuthStatus(defaultTransport());
    })
      .then((data) => {
        if (cancelled || !data) return;
        if (!data.authConfigured) {
          setAuthState("authenticated");
        } else {
          setAuthState(data.authenticated ? "authenticated" : "unauthenticated");
        }
      })
      .catch(() => {
        if (!cancelled) setAuthState("unauthenticated");
      });
    return () => { cancelled = true; };
  }, [deploymentMode]);

  const login = useCallback(async (username: string, password: string) => {
    setLoggingIn(true);
    setLoginError(null);
    try {
      const { apiAuthLogin, defaultTransport } = await import("../services/api/index.js");
      const result = await apiAuthLogin(username, password, defaultTransport());
      if (!result.ok) {
        setLoginError(result.error || "Invalid credentials");
        return false;
      }
      setAuthState("authenticated");
      return true;
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : "Network error");
      return false;
    } finally {
      setLoggingIn(false);
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      const { apiAuthLogout, defaultTransport } = await import("../services/api/index.js");
      await apiAuthLogout(defaultTransport());
    } catch (err) {
      // Ignore — clear local state regardless (logout failure shouldn't block UI)
      console.warn("[useAuth] logout request failed (clearing local state anyway):", err instanceof Error ? err.message : String(err));
    }
    setAuthState("unauthenticated");
  }, []);

  return { authState, login, logout, loginError, loggingIn };
}
