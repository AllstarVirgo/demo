import { navigate } from "../router";

export function Logo({ compact }: { compact?: boolean }) {
  return (
    <a
      href="/"
      className="logo"
      onClick={(e) => {
        e.preventDefault();
        navigate("/");
      }}
      aria-label="返回首页"
    >
      <svg width="24" height="24" viewBox="0 0 32 32" aria-hidden>
        <circle cx="11" cy="16" r="9" fill="currentColor" />
        <circle cx="24" cy="11" r="5" fill="var(--accent)" />
        <circle cx="24" cy="23" r="4" fill="currentColor" />
      </svg>
      {!compact && <span>Atoms Demo</span>}
    </a>
  );
}
