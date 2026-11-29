#!/usr/bin/env python3
"""Behavioral checks for the deterministic ui-ux-pro-max renderer."""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

import render_skill_md as renderer


PASS = 0
FAIL = 0


def check(name: str, condition: bool, detail: str = "") -> None:
    global PASS, FAIL
    if condition:
        PASS += 1
        print(f"✅ {name}")
    else:
        FAIL += 1
        suffix = f" — {detail}" if detail else ""
        print(f"❌ {name}{suffix}")


def main() -> int:
    expected = (renderer.SKILL_ROOT / "SKILL.md").read_text(encoding="utf-8")
    rendered = renderer.render_skill()
    check(
        "vendor templates reproduce the committed SKILL.md byte-for-byte",
        rendered == expected and "{{" not in rendered,
    )

    stage = renderer.assemble_template()
    caught = []
    for correction in renderer.CORRECTIONS:
        altered_precondition = (
            correction.before[:-1] + "<!-- upstream drift -->" + correction.before[-1:]
        )
        drifted = stage.replace(
            correction.before,
            altered_precondition,
            1,
        )
        try:
            renderer.apply_correction(drifted, correction)
        except AssertionError:
            caught.append(correction.name)
        stage = renderer.apply_correction(stage, correction)
    check(
        "every declared local correction rejects its own precondition drift",
        len(caught) == len(renderer.CORRECTIONS),
        f"caught={len(caught)} total={len(renderer.CORRECTIONS)}",
    )

    with tempfile.TemporaryDirectory(prefix="render-skill-md-") as temp_dir:
        isolated_root = Path(temp_dir) / "ui-ux-pro-max"
        shutil.copytree(renderer.SKILL_ROOT / "templates", isolated_root / "templates")
        target = isolated_root / "SKILL.md"
        sentinel = "existing output must survive\n"
        target.write_text(sentinel, encoding="utf-8")
        base_path = isolated_root / "templates/base/skill-content.md"
        original_base = base_path.read_text(encoding="utf-8")
        base_path.write_text(
            original_base.replace(
                "- **Stack**: React Native (this project's only tech stack)",
                "- **Stack**: upstream changed this contract",
                1,
            ),
            encoding="utf-8",
        )
        failed_closed = False
        try:
            renderer.write_skill(isolated_root)
        except AssertionError:
            failed_closed = target.read_text(encoding="utf-8") == sentinel
        check(
            "template drift fails before the existing target is overwritten",
            failed_closed,
        )

        moved_command = (
            'python3 skills/ui-ux-pro-max/scripts/search.py "<product_type> '
            '<industry> <keywords>" --design-system [-p "Project Name"]'
        )
        corrected_command = moved_command.replace(
            "python3 skills/ui-ux-pro-max/scripts/search.py",
            'python3 "$SKILL_DIR/scripts/search.py"',
        )
        base_path.write_text(
            original_base.replace(moved_command, corrected_command, 1)
            + f"\n\n## Unrelated vendor note\n\n```bash\n{moved_command}\n```\n",
            encoding="utf-8",
        )
        target.write_text(sentinel, encoding="utf-8")
        moved_failed_closed = False
        try:
            renderer.write_skill(isolated_root)
        except AssertionError:
            moved_failed_closed = target.read_text(encoding="utf-8") == sentinel
        check(
            "moving an old-form command while preserving its global count stays red",
            moved_failed_closed,
        )

        base_path.write_text(original_base, encoding="utf-8")
        renderer.write_skill(isolated_root)
        check(
            "restoring the vendor template produces the same output hash",
            target.read_text(encoding="utf-8") == expected,
        )

    print(f"{PASS}/{PASS + FAIL} PASS")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
