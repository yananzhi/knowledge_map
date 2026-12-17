import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

interface LoginPageProps {
  onLogin: (username: string, password: string) => Promise<boolean>;
  error: string | null;
  loggingIn: boolean;
}

export function LoginPage({ onLogin, error, loggingIn }: LoginPageProps) {
  const { t } = useTranslation();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    onLogin(username, password);
  };

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        height: "100vh",
        width: "100vw",
        backgroundColor: "#f5f5f5",
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
      }}
    >
      <form
        onSubmit={handleSubmit}
        style={{
          background: "#fff",
          borderRadius: 8,
          padding: "32px 28px",
          width: "90%",
          maxWidth: 340,
          boxShadow: "0 2px 16px rgba(0,0,0,0.12)",
        }}
      >
        <div
          style={{
            fontSize: 20,
            fontWeight: 600,
            marginBottom: 4,
            color: "#333",
            textAlign: "center",
          }}
        >
          KnowledgeWorld
        </div>
        <div
          style={{
            fontSize: 13,
            color: "#888",
            marginBottom: 24,
            textAlign: "center",
          }}
        >
          {t("login.pleaseLogin")}
        </div>

        <div style={{ marginBottom: 14 }}>
          <label
            htmlFor="login-username"
            style={{
              display: "block",
              fontSize: 13,
              fontWeight: 500,
              color: "#555",
              marginBottom: 4,
            }}
          >
            {t("login.username")}
          </label>
          <input
            id="login-username"
            type="text"
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            disabled={loggingIn}
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: "8px 12px",
              fontSize: 14,
              border: "1px solid #ddd",
              borderRadius: 4,
              outline: "none",
            }}
          />
        </div>

        <div style={{ marginBottom: 18 }}>
          <label
            htmlFor="login-password"
            style={{
              display: "block",
              fontSize: 13,
              fontWeight: 500,
              color: "#555",
              marginBottom: 4,
            }}
          >
            {t("login.password")}
          </label>
          <input
            id="login-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={loggingIn}
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: "8px 12px",
              fontSize: 14,
              border: "1px solid #ddd",
              borderRadius: 4,
              outline: "none",
            }}
          />
        </div>

        {error && (
          <div
            style={{
              fontSize: 13,
              color: "#d32f2f",
              marginBottom: 12,
              textAlign: "center",
            }}
          >
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={loggingIn || !username || !password}
          style={{
            width: "100%",
            padding: "10px 0",
            fontSize: 14,
            fontWeight: 600,
            color: "#fff",
            background: loggingIn || !username || !password ? "#ccc" : "#1976d2",
            border: "none",
            borderRadius: 4,
            cursor: loggingIn || !username || !password ? "not-allowed" : "pointer",
            transition: "background-color 0.15s",
          }}
        >
          {loggingIn ? t("login.loggingIn") : t("login.login")}
        </button>
      </form>
    </div>
  );
}
