import { t } from "../../i18n.js";

const MAX_DIFF_LINES = 5000;

/** unified diff 逐行着色（跳过 diff/index/±±± 头，@@ 作分隔）。 */
export function DiffView({ text }: { text: string }) {
  const lines = text.split("\n");
  const shown = lines.slice(0, MAX_DIFF_LINES);
  return (
    <pre className="diff-view">
      {shown.map((l, i) => {
        if (
          l.startsWith("diff ") ||
          l.startsWith("index ") ||
          l.startsWith("+++") ||
          l.startsWith("---") ||
          l.startsWith("new file") ||
          l.startsWith("deleted file") ||
          l.startsWith("similarity") ||
          l.startsWith("rename")
        ) {
          return null;
        }
        const cls = l.startsWith("@@") ? "hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : "ctx";
        return (
          <div key={i} className={cls}>
            {l || " "}
          </div>
        );
      })}
      {lines.length > MAX_DIFF_LINES && <div className="hunk">{t("diff.limit", { count: MAX_DIFF_LINES })}</div>}
    </pre>
  );
}
