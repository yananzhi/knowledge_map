import { Layout } from "./components/Layout/Layout.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { LoginPage } from "./components/LoginPage/LoginPage.js";
import { MapProvider } from "./contexts/MapContext.js";
import { useAuth } from "./hooks/useAuth.js";
import { useDeploymentMode } from "./contexts/DeploymentModeContext.js";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { apiGetConfig } from "./services/api/index.js";
import i18n from "./i18n/index.js";

export default function App() {
  const deploymentMode = useDeploymentMode();
  const { authState, login, logout, loginError, loggingIn } = useAuth();
  const { t } = useTranslation();

  // Load user language preference from config once authenticated
  useEffect(() => {
    if (authState !== "authenticated") return;
    let cancelled = false;
    apiGetConfig("default")
      .then((config) => {
        if (!cancelled && config.language && config.language !== i18n.language) {
          i18n.changeLanguage(config.language);
        }
      })
      .catch(() => {
        // Config load failure is non-fatal; default language (zh-CN) is used
      });
    return () => { cancelled = true; };
  }, [authState]);

  // Desktop mode: never show login page — single user, auth is irrelevant.
  // Even if useAuth temporarily sets authState to "unauthenticated" (due to
  // React StrictMode double-mount or transport init race), skip the login UI.
  if (authState === "checking") {
    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          height: "100vh",
          color: "#999",
          fontSize: 14,
        }}
      >
        {t("app.checkingAuth")}
      </div>
    );
  }

  if (authState === "unauthenticated" && deploymentMode !== "desktop") {
    return <LoginPage onLogin={login} error={loginError} loggingIn={loggingIn} />;
  }

  return (
    <ErrorBoundary>
      <MapProvider>
        <Layout onLogout={logout} />
      </MapProvider>
    </ErrorBoundary>
  );
}
