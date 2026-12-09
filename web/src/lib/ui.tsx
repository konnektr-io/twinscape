import type { ReactNode } from "react";

export function cx(...c: (string | false | null | undefined)[]): string {
  return c.filter(Boolean).join(" ");
}

export function Section({ title, right, children, className }: { title: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("border-b border-slate-800/80 px-3 py-2.5", className)}>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{title}</h3>
        {right}
      </div>
      {children}
    </section>
  );
}

export function Btn({ children, onClick, active, title, disabled, className, testid }: {
  children: ReactNode; onClick?: () => void; active?: boolean; title?: string; disabled?: boolean; className?: string; testid?: string;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      data-testid={testid}
      onClick={onClick}
      className={cx(
        "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors disabled:opacity-40",
        active ? "border-sky-500/60 bg-sky-500/15 text-sky-200" : "border-slate-700 bg-slate-900/70 text-slate-300 hover:bg-slate-800",
        className,
      )}
    >
      {children}
    </button>
  );
}

const BADGE: Record<string, string> = {
  ok: "bg-emerald-500/15 text-emerald-300 border-emerald-600/40",
  ready: "bg-emerald-500/15 text-emerald-300 border-emerald-600/40",
  succeeded: "bg-emerald-500/15 text-emerald-300 border-emerald-600/40",
  stale: "bg-amber-500/15 text-amber-300 border-amber-600/40",
  loading: "bg-sky-500/15 text-sky-300 border-sky-600/40",
  running: "bg-sky-500/15 text-sky-300 border-sky-600/40",
  pending: "bg-sky-500/15 text-sky-300 border-sky-600/40",
  failed: "bg-rose-500/15 text-rose-300 border-rose-600/40",
  error: "bg-rose-500/15 text-rose-300 border-rose-600/40",
  "never-built": "bg-slate-500/15 text-slate-300 border-slate-600/40",
  static: "bg-slate-500/15 text-slate-400 border-slate-700/40",
  idle: "bg-slate-500/10 text-slate-500 border-slate-700/40",
};

export function Badge({ state, children }: { state: string; children?: ReactNode }) {
  return (
    <span className={cx("rounded border px-1.5 py-px text-[10px] font-medium", BADGE[state] ?? BADGE.idle)}>{children ?? state}</span>
  );
}

export function fmtBytes(n?: number): string {
  if (!n) return "–";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function NumInput({ value, onChange, step = 0.01, w = "w-16" }: { value: number; onChange: (v: number) => void; step?: number; w?: string }) {
  return (
    <input
      type="number"
      step={step}
      value={Number.isFinite(value) ? value : 0}
      onChange={(e) => onChange(parseFloat(e.target.value) || 0)}
      className={cx(w, "rounded border border-slate-700 bg-slate-950 px-1 py-0.5 text-right text-[11px] tabular-nums text-slate-200")}
    />
  );
}
