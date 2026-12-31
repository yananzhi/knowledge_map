import { useId } from "react";
import { ModelIcon } from "../ModelIcon.js";

export function ProviderMark({ provider }: { provider: string }) {
  const id = useId();
  const marks: Record<string, React.ReactNode> = {
    deepseek: <>
      <path fill="#3769fb" d="M3 13q4 5 9 2C19 10 22 9 29 16q2-6 8-5-4 3-2 5l4 1q-1 4-7 4C27 36 6 36 2 19q-2-8 1-6" />
      <path fill="white" d="M10 18c10-3 12 9 18 7-8 6-11-6-18-7" /><circle cx="7" cy="19" r="1.1" fill="white" />
    </>,
    google: <>
      <defs><linearGradient id={id} x2="1" y2=".8"><stop stopColor="#ea6650" /><stop offset=".28" stopColor="#b45bc8" />
        <stop offset=".6" stopColor="#427af5" /><stop offset="1" stopColor="#47d4e0" /></linearGradient></defs>
      <path d="M20 1Q22 18 39 20 22 22 20 39 18 22 1 20 18 18 20 1" fill={"url(#" + id + ")"} />
    </>,
    fangzhou: <><path d="M3 33 19 5h5l-9 20h21l-5 8Z" fill="#2556ed" /><path d="m25 7 9 15H19z" fill="#48beff" /></>,
    "opencode-go": <><path d="M5 3h30v34H5z" fill="#252932" /><path d="M12 10h16v20H12z" fill="white" />
      <path d="M12 18h16v12H12z" fill="#a6abba" /></>,
    "command-go": <path d="m5 10 10 10L5 30M19 30h15" fill="none" stroke="#7950cd" strokeLinecap="round" strokeWidth="5" />,
  };
  return <span className="llm-logo" aria-hidden="true">
    {Object.hasOwn(marks, provider) ? <svg viewBox="0 0 40 40">{marks[provider]}</svg> : <ModelIcon name="globe" size={22} />}
  </span>;
}
