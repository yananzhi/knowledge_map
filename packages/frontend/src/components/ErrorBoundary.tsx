import { Component, type ReactNode } from "react";
import i18n from "../i18n/index.js";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 20, color: "red", whiteSpace: "pre-wrap", fontSize: 14 }}>
          <h3>{i18n.t("errorBoundary.title")}</h3>
          <div>{this.state.error.message}</div>
          <div style={{ marginTop: 8, fontSize: 12, color: "#666" }}>{this.state.error.stack}</div>
        </div>
      );
    }
    return this.props.children;
  }
}
