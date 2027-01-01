import { useState } from "react";
import { useTranslation } from "react-i18next";
import { connectionProxyUrl, isHttpProxyUrl, type ConnectionProxy, type LlmModel } from "@knowledge-world/shared";

interface Endpoint {
  protocol: string;
  host: string;
  port: string;
  auth: string;
}

function splitEndpoint(value?: string | null): Endpoint {
  if (!value || !isHttpProxyUrl(value)) return { protocol: "http", host: "127.0.0.1", port: "", auth: "" };
  const { protocol, hostname, port, username, password } = new URL(value);
  return {
    protocol: protocol.slice(0, -1), host: hostname, port: port || (protocol === "https:" ? "443" : "80"),
    // Preserve existing authenticated proxies without exposing credentials in the address field.
    auth: username || password ? username + (password ? ":" + password : "") + "@" : "",
  };
}

function endpointUrl({ protocol, host, port, auth }: Endpoint): string {
  const address = host.trim();
  if (!address || /[\s@/?#\\]/.test(address) || !/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) return "";
  const name = address.includes(":") && !address.startsWith("[") ? "[" + address + "]" : address;
  const value = protocol + "://" + auth + name + ":" + port;
  return isHttpProxyUrl(value) ? value : "";
}

export function proxyLabel(value: string, short = false): string {
  const { protocol, host, port } = splitEndpoint(value);
  if (!port) return "—";
  return short ? port : protocol + "://" + host + ":" + port;
}

function EndpointFields({ value, onChange }: { value: Endpoint; onChange: (value: Endpoint) => void }) {
  const { t } = useTranslation();
  const invalid = !endpointUrl(value);
  return <>
    <div className="llm-proxy-address">
      <label>{t("settings.connections.proxyProtocol")}
        <select value={value.protocol} onChange={e => onChange({ ...value, protocol: e.target.value })}>
          <option value="http">HTTP</option><option value="https">HTTPS</option>
        </select>
      </label>
      <label>{t("settings.connections.proxy")}
        <input value={value.host} autoComplete="off" spellCheck={false}
          onChange={e => onChange({ ...value, host: e.target.value, auth: "" })} />
      </label>
      <label>{t("settings.connections.proxyPort")}
        <input value={value.port} inputMode="numeric" autoComplete="off" placeholder="7890" autoFocus={!value.port}
          onChange={e => onChange({ ...value, port: e.target.value })} />
      </label>
    </div>
    {invalid && <small className={value.port ? "danger" : ""}>{t("settings.connections.proxyInvalid")}</small>}
  </>;
}

export function ConnectionProxyFields({ proxy, onChange }: {
  proxy?: ConnectionProxy; onChange: (value: ConnectionProxy) => void;
}) {
  const { t } = useTranslation();
  const [endpoint, setEndpoint] = useState(() => splitEndpoint(proxy?.url));
  const value = proxy ?? { enabled: false, url: "", for_list: true, for_models: true };
  return <div className="llm-proxy">
    <label className="llm-check llm-proxy-toggle">{t("settings.connections.useProxy")}
      <input type="checkbox" role="switch" checked={value.enabled}
        onChange={e => onChange({ ...value, enabled: e.target.checked })} />
    </label>
    {value.enabled && <div className="llm-proxy-panel">
      <EndpointFields value={endpoint} onChange={next => {
        setEndpoint(next);
        onChange({ ...value, url: endpointUrl(next) });
      }} />
      <strong>{t("settings.connections.proxyUsage")}</strong>
      <label className="llm-check"><input type="checkbox" checked={value.for_list} disabled={!value.for_models}
        onChange={e => onChange({ ...value, for_list: e.target.checked })} />{t("settings.connections.list")}</label>
      <label className="llm-check"><input type="checkbox" checked={value.for_models} disabled={!value.for_list}
        onChange={e => onChange({ ...value, for_models: e.target.checked })} />{t("settings.connections.proxyCalls")}</label>
    </div>}
  </div>;
}

export function ModelProxyFields({ proxy, value, onChange }: {
  proxy?: ConnectionProxy; value: LlmModel["proxy_url"]; onChange: (url: LlmModel["proxy_url"]) => void;
}) {
  const { t } = useTranslation();
  const [endpoint, setEndpoint] = useState(() => splitEndpoint(value));
  const mode = value === undefined ? "inherit" : value === null ? "direct" : "custom";
  const inherited = connectionProxyUrl(proxy, "for_models");
  return <div className="llm-proxy">
    <label>{t("settings.connections.modelProxy")}
      <select value={mode} onChange={e => {
        const choice = e.target.value;
        onChange(choice === "custom" ? endpointUrl(endpoint) : choice === "direct" ? null : undefined);
      }}>
        <option value="inherit">{t("settings.connections.proxyInherit")} · {inherited
          ? proxyLabel(inherited) : t("settings.connections.proxyDirect")}</option>
        <option value="direct">{t("settings.connections.proxyForceDirect")}</option>
        <option value="custom">{t("settings.connections.proxyCustom")}</option>
      </select>
    </label>
    {mode === "custom" && <div className="llm-proxy-panel">
      <EndpointFields value={endpoint} onChange={next => {
        setEndpoint(next);
        onChange(endpointUrl(next));
      }} />
    </div>}
  </div>;
}
