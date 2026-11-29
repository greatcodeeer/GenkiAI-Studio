import { useId } from "react";
export interface SelectOption { id: string; label: string }
/** One keyboard-accessible dropdown for every model and effort field. */
export function SelectField({ label, value, options, onChange, disabled, testId }: {
  label: string; value: string; options: readonly SelectOption[]; onChange: (value: string) => void; disabled?: boolean; testId?: string;
}) {
  const id = useId();
  return <select id={id} className="model-select" aria-label={label} title={options.find((o) => o.id === value)?.label ?? value} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} data-testid={testId}>
    {!options.some((o) => o.id === value) && <option value={value} disabled>{value || "—"}</option>}
    {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
  </select>;
}
