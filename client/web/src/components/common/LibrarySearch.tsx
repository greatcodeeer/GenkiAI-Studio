export function LibrarySearch({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) {
  return <div className="library-search">
    <input type="search" value={value} placeholder={label} aria-label={label}
      onChange={(ev) => onChange(ev.target.value)}
      onKeyDown={(ev) => {
        if (ev.key === "Escape" && !ev.nativeEvent.isComposing && value) {
          ev.stopPropagation();
          onChange("");
        }
      }} />
  </div>;
}
