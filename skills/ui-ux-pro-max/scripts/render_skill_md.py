#!/usr/bin/env python3
"""Render the Claude ui-ux-pro-max skill from the vendored templates.

The vendored template is intentionally kept upstream-shaped. Local corrections are
applied only through ``Correction`` entries below; ``apply_corrections`` asserts the
exact old shape and occurrence count before every replacement so upstream drift
cannot silently regenerate a stale SKILL.md.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path


SKILL_ROOT = Path(__file__).resolve().parents[1]


@dataclass(frozen=True)
class Correction:
    name: str
    before: str
    after: str
    expected_count: int = 1


CORRECTIONS = (
    Correction(
        "frontmatter inventory",
        "UI/UX design intelligence. 67 styles, 161 palettes, 57 font pairings, 25 charts, 16 stacks (React, Next.js, Vue, Svelte, Astro, SwiftUI, React Native, Flutter, Nuxt, Nuxt UI, Tailwind, shadcn/ui, Jetpack Compose, Three.js, Angular, Laravel). Actions: plan, build, create, design, implement, review, fix, improve, optimize, enhance, refactor, check UI/UX code. Projects: website, landing page, dashboard, admin panel, e-commerce, SaaS, portfolio, blog, mobile app, .html, .tsx, .vue, .svelte. Elements: button, modal, navbar, sidebar, card, table, form, chart. Styles: glassmorphism, claymorphism, minimalism, brutalism, neumorphism, bento grid, dark mode, responsive, skeuomorphism, flat design. Topics: color palette, accessibility, animation, layout, typography, font pairing, spacing, hover, shadow, gradient. Integrations: shadcn/ui MCP for component search and examples.",
        "UI/UX design intelligence. 84 styles, 161 palettes, 73 font pairings, 25 charts, 99 UX guidelines, 16 stacks (React, Next.js, Vue, Svelte, Astro, Angular, Laravel, Tailwind, shadcn/ui, Nuxt, Nuxt UI, SwiftUI, React Native, Flutter, Jetpack Compose, Three.js). Actions: plan, build, create, design, implement, review, fix, improve, optimize, enhance, refactor, check UI/UX code. Projects: website, landing page, dashboard, admin panel, e-commerce, SaaS, portfolio, blog, mobile app, .html, .tsx, .vue, .svelte. Elements: button, modal, navbar, sidebar, card, table, form, chart. Styles: glassmorphism, claymorphism, minimalism, brutalism, neumorphism, bento grid, dark mode, responsive, skeuomorphism, flat design. Topics: color palette, accessibility, animation, layout, typography, font pairing, spacing, hover, shadow, gradient.",
    ),
    Correction(
        "body inventory",
        "Comprehensive design guide for web and mobile applications. Contains 67 styles, 161 color palettes, 57 font pairings, 99 UX guidelines, and 25 chart types across 16 technology stacks. Searchable database with priority-based recommendations.",
        "Comprehensive design guide for web and mobile applications. Contains 84 UI styles, 161 color palettes, 73 font pairings, 1923 Google Fonts, 99 UX guidelines, 105 icon recommendations and 25 chart types across 16 technology stacks. Searchable database with priority-based recommendations.",
    ),
    Correction(
        "quick-reference spacing",
        "Comprehensive design guide for web and mobile applications. Contains 84 UI styles, 161 color palettes, 73 font pairings, 1923 Google Fonts, 99 UX guidelines, 105 icon recommendations and 25 chart types across 16 technology stacks. Searchable database with priority-based recommendations.\n## When to Apply",
        "Comprehensive design guide for web and mobile applications. Contains 84 UI styles, 161 color palettes, 73 font pairings, 1923 Google Fonts, 99 UX guidelines, 105 icon recommendations and 25 chart types across 16 technology stacks. Searchable database with priority-based recommendations.\n\n## When to Apply",
    ),
    Correction(
        "quick-reference boundary",
        "Search specific domains using the CLI tool below.\n\n---\n# Prerequisites",
        "Search specific domains using the CLI tool below.\n\n---\n\n---\n\n# Prerequisites",
    ),
    Correction(
        "absolute skill directory setup",
        "# Prerequisites\n\nCheck if Python is installed:",
        """# Prerequisites

This skill is shared across projects, so every command below is written against `$SKILL_DIR` —
the absolute directory holding this SKILL.md (the path you were given when this standard was
referenced). Set it once per shell:

```bash
SKILL_DIR="<absolute path to this skill directory>"
```

`search.py` runs from any working directory. `--persist` writes `design-system/` into the
current working directory, so run it from the project root you are building.

Check if Python is installed:""",
    ),
    Correction(
        "project stack selection",
        "- **Stack**: React Native (this project's only tech stack)",
        "- **Stack**: whatever the project actually uses — see Available Stacks below (16 supported)",
    ),
    Correction(
        "required design system command",
        """**Always start with `--design-system`** to get comprehensive recommendations with reasoning:

```bash
python3 skills/ui-ux-pro-max/scripts/search.py "<product_type> <industry> <keywords>" --design-system [-p "Project Name"]
```""",
        """**Always start with `--design-system`** to get comprehensive recommendations with reasoning:

```bash
python3 "$SKILL_DIR/scripts/search.py" "<product_type> <industry> <keywords>" --design-system [-p "Project Name"]
```""",
    ),
    Correction(
        "design system example command",
        """**Example:**
```bash
python3 skills/ui-ux-pro-max/scripts/search.py "beauty spa wellness service" --design-system -p "Serenity Spa"
```""",
        """**Example:**
```bash
python3 "$SKILL_DIR/scripts/search.py" "beauty spa wellness service" --design-system -p "Serenity Spa"
```""",
    ),
    Correction(
        "persist design system command",
        """To save the design system for **hierarchical retrieval across sessions**, add `--persist`:

```bash
python3 skills/ui-ux-pro-max/scripts/search.py "<query>" --design-system --persist -p "Project Name"
```""",
        """To save the design system for **hierarchical retrieval across sessions**, add `--persist`:

```bash
python3 "$SKILL_DIR/scripts/search.py" "<query>" --design-system --persist -p "Project Name"
```""",
    ),
    Correction(
        "detailed domain search command",
        """After getting the design system, use domain searches to get additional details:

```bash
python3 skills/ui-ux-pro-max/scripts/search.py "<keyword>" --domain <domain> [-n <max_results>]
```""",
        """After getting the design system, use domain searches to get additional details:

```bash
python3 "$SKILL_DIR/scripts/search.py" "<keyword>" --domain <domain> [-n <max_results>]
```""",
    ),
    Correction(
        "project-scoped persistence paths",
        """This creates:
- `design-system/MASTER.md` — Global Source of Truth with all design rules
- `design-system/pages/` — Folder for page-specific overrides

**With page-specific override:**
```bash
python3 skills/ui-ux-pro-max/scripts/search.py "<query>" --design-system --persist -p "Project Name" --page "dashboard"
```

This also creates:
- `design-system/pages/dashboard.md` — Page-specific deviations from Master

**How hierarchical retrieval works:**
1. When building a specific page (e.g., "Checkout"), first check `design-system/pages/checkout.md`
2. If the page file exists, its rules **override** the Master file
3. If not, use `design-system/MASTER.md` exclusively

**Context-aware retrieval prompt:**
```
I am building the [Page Name] page. Please read design-system/MASTER.md.
Also check if design-system/pages/[page-name].md exists.
If the page file exists, prioritize its rules.
If not, use the Master rules exclusively.
Now, generate the code...
```""",
        """This creates:
- `design-system/<project-slug>/MASTER.md` — Global Source of Truth with all design rules
  (`<project-slug>` = the `-p` name lowercased with spaces turned into hyphens)
- `design-system/<project-slug>/pages/` — Folder for page-specific overrides

**With page-specific override:**
```bash
python3 "$SKILL_DIR/scripts/search.py" "<query>" --design-system --persist -p "Project Name" --page "dashboard"
```

This also creates:
- `design-system/<project-slug>/pages/dashboard.md` — Page-specific deviations from Master

**How hierarchical retrieval works:**
1. When building a specific page (e.g., "Checkout"), first check `design-system/<project-slug>/pages/checkout.md`
2. If the page file exists, its rules **override** the Master file
3. If not, use `design-system/<project-slug>/MASTER.md` exclusively

**Context-aware retrieval prompt:**
```
I am building the [Page Name] page. Please read design-system/<project-slug>/MASTER.md.
Also check if design-system/<project-slug>/pages/[page-name].md exists.
If the page file exists, prioritize its rules.
If not, use the Master rules exclusively.
Now, generate the code...
```""",
    ),
    Correction(
        "domain examples and stack command",
        """| React Native perf | `react` | `--domain react "rerender memo list"` |
| App interface a11y | `web` | `--domain web "accessibilityLabel touch safe-areas"` |
| AI prompt / CSS keywords | `prompt` | `--domain prompt "minimalism"` |

### Step 4: Stack Guidelines (React Native)

Get React Native implementation-specific best practices:

```bash
python3 skills/ui-ux-pro-max/scripts/search.py "<keyword>" --stack react-native
```""",
        """| React / Next.js perf | `react` | `--domain react "rerender memo cache"` |
| App interface a11y | `web` | `--domain web "accessibilityLabel touch safe-areas"` |
| Icon picks | `icons` | `--domain icons "settings search upload"` |
| Individual Google Fonts | `google-fonts` | `--domain google-fonts "geometric sans"` |

### Step 4: Stack Guidelines

Get implementation best practices for the project's stack:

```bash
python3 "$SKILL_DIR/scripts/search.py" "<keyword>" --stack <stack>
```""",
    ),
    Correction(
        "example workflow commands",
        """### Step 2: Generate Design System (REQUIRED)

```bash
python3 skills/ui-ux-pro-max/scripts/search.py "AI search tool modern minimal" --design-system -p "AI Search"
```

**Output:** Complete design system with pattern, style, colors, typography, effects, and anti-patterns.

### Step 3: Supplement with Detailed Searches (as needed)

```bash
# Get style options for a modern tool product
python3 skills/ui-ux-pro-max/scripts/search.py "minimalism dark mode" --domain style

# Get UX best practices for search interaction and loading
python3 skills/ui-ux-pro-max/scripts/search.py "search loading animation" --domain ux
```

### Step 4: Stack Guidelines

```bash
python3 skills/ui-ux-pro-max/scripts/search.py "list performance navigation" --stack react-native
```

**Then:** Synthesize design system + detailed searches and implement the design.""",
        """### Step 2: Generate Design System (REQUIRED)

```bash
python3 "$SKILL_DIR/scripts/search.py" "AI search tool modern minimal" --design-system -p "AI Search"
```

**Output:** Complete design system with pattern, style, colors, typography, effects, and anti-patterns.

### Step 3: Supplement with Detailed Searches (as needed)

```bash
# Get style options for a modern tool product
python3 "$SKILL_DIR/scripts/search.py" "minimalism dark mode" --domain style

# Get UX best practices for search interaction and loading
python3 "$SKILL_DIR/scripts/search.py" "search loading animation" --domain ux
```

### Step 4: Stack Guidelines

```bash
python3 "$SKILL_DIR/scripts/search.py" "list performance navigation" --stack react-native
```

**Then:** Synthesize design system + detailed searches and implement the design.""",
    ),
    Correction(
        "output format commands",
        """The `--design-system` flag supports two output formats:

```bash
# ASCII box (default) - best for terminal display
python3 skills/ui-ux-pro-max/scripts/search.py "fintech crypto" --design-system

# Markdown - best for documentation
python3 skills/ui-ux-pro-max/scripts/search.py "fintech crypto" --design-system -f markdown
```""",
        """The `--design-system` flag supports two output formats:

```bash
# ASCII box (default) - best for terminal display
python3 "$SKILL_DIR/scripts/search.py" "fintech crypto" --design-system

# Markdown - best for documentation
python3 "$SKILL_DIR/scripts/search.py" "fintech crypto" --design-system -f markdown
```""",
    ),
    Correction(
        "available domains and stacks",
        """| Domain | Use For | Example Keywords |
|--------|---------|------------------|
| `product` | Product type recommendations | SaaS, e-commerce, portfolio, healthcare, beauty, service |
| `style` | UI styles, colors, effects | glassmorphism, minimalism, dark mode, brutalism |
| `typography` | Font pairings, Google Fonts | elegant, playful, professional, modern |
| `color` | Color palettes by product type | saas, ecommerce, healthcare, beauty, fintech, service |
| `landing` | Page structure, CTA strategies | hero, hero-centric, testimonial, pricing, social-proof |
| `chart` | Chart types, library recommendations | trend, comparison, timeline, funnel, pie |
| `ux` | Best practices, anti-patterns | animation, accessibility, z-index, loading |
| `react` | React/Next.js performance | waterfall, bundle, suspense, memo, rerender, cache |
| `web` | App interface guidelines (iOS/Android/React Native) | accessibilityLabel, touch targets, safe areas, Dynamic Type |
| `prompt` | AI prompts, CSS keywords | (style name) |

### Available Stacks

| Stack | Focus |
|-------|-------|
| `react-native` | Components, Navigation, Lists |""",
        """| Domain | Use For | Example Keywords |
|--------|---------|------------------|
| `product` | Product-type recommendations | SaaS, e-commerce, portfolio, healthcare, beauty, service |
| `style` | UI styles, colors, effects (84 rows) | glassmorphism, minimalism, dark mode, brutalism |
| `color` | Color palettes by product type (161 rows) | saas, ecommerce, healthcare, beauty, fintech, service |
| `typography` | Font pairings (73 rows) | elegant, playful, professional, modern |
| `google-fonts` | Individual Google Fonts (1923 rows) | geometric sans, serif display, monospace |
| `landing` | Page structure, CTA strategies | hero, hero-centric, testimonial, pricing, social-proof |
| `chart` | Chart types, library recommendations (25 rows) | trend, comparison, timeline, funnel, pie |
| `ux` | Best practices, anti-patterns (99 guidelines) | animation, accessibility, z-index, loading |
| `icons` | Recommended icon set (105 rows, Phosphor-first) | settings, search, upload, chevron |
| `react` | React / Next.js performance | waterfall, bundle, suspense, memo, rerender, cache |
| `web` | App interface guidelines (iOS / Android / React Native) | accessibilityLabel, touch targets, safe areas, Dynamic Type |

### Available Stacks

| Stack | Focus |
|-------|-------|
| `react` | Components, patterns, performance |
| `nextjs` | Components, patterns, performance |
| `vue` | Components, patterns, performance |
| `svelte` | Components, patterns, performance |
| `astro` | Components, patterns, performance |
| `angular` | Components, patterns, performance |
| `laravel` | Components, patterns, performance |
| `html-tailwind` | Components, patterns, performance |
| `shadcn` | Components, patterns, performance |
| `nuxtjs` | Components, patterns, performance |
| `nuxt-ui` | Components, patterns, performance |
| `swiftui` | Components, patterns, performance |
| `react-native` | Components, patterns, performance |
| `flutter` | Components, patterns, performance |
| `jetpack-compose` | Components, patterns, performance |
| `threejs` | Components, patterns, performance |""",
    ),
    Correction(
        "stack-specific tip",
        "- Always add `--stack react-native` for implementation-specific guidance",
        "- Always add `--stack <your stack>` for implementation-specific guidance",
    ),
    Correction(
        "icon data path",
        "- 默认图标库使用 **Phosphor (`@phosphor-icons/react`)**。`src/ui-ux-pro-max/data/icons.csv` 中列出的只是常用推荐图标，不是完整集合。",
        "- 默认图标库使用 **Phosphor (`@phosphor-icons/react`)**。`$SKILL_DIR/data/icons.csv` (queryable via `--domain icons`) 中列出的只是常用推荐图标，不是完整集合。",
    ),
)


def assemble_template(skill_root: Path = SKILL_ROOT) -> str:
    base_path = skill_root / "templates/base/skill-content.md"
    quick_reference_path = skill_root / "templates/base/quick-reference.md"
    platform_path = skill_root / "templates/platforms/claude.json"

    base = base_path.read_text(encoding="utf-8")
    platform = json.loads(platform_path.read_text(encoding="utf-8"))

    assert platform["platform"] == "claude", "claude.json platform contract changed"
    assert platform["folderStructure"]["skillPath"] == "skills/ui-ux-pro-max", (
        "claude.json skillPath contract changed"
    )
    assert platform["folderStructure"]["filename"] == "SKILL.md", (
        "claude.json output filename contract changed"
    )
    assert platform["sections"]["quickReference"] is True, (
        "claude.json quickReference contract changed"
    )

    placeholders = {
        "{{TITLE}}": platform["title"],
        "{{DESCRIPTION}}": platform["description"],
        "{{QUICK_REFERENCE}}": quick_reference_path.read_text(encoding="utf-8"),
    }
    for token, value in placeholders.items():
        assert base.count(token) == 1, f"expected exactly one {token} placeholder"
        assert isinstance(value, str) and value, f"replacement for {token} is empty"
        base = base.replace(token, value)

    frontmatter = platform["frontmatter"]
    assert "\n" not in frontmatter["name"], "frontmatter name must stay one line"
    assert "\n" not in frontmatter["description"], (
        "frontmatter description must stay one line"
    )
    return (
        f"---\nname: {frontmatter['name']}\n"
        f"description: {frontmatter['description']}\n---\n\n{base}\n"
    )


def apply_correction(text: str, correction: Correction) -> str:
    actual_count = text.count(correction.before)
    # This assertion is the fail-closed contract for every local correction.
    assert actual_count == correction.expected_count, (
        f"template drift before correction '{correction.name}': "
        f"expected {correction.expected_count} exact occurrence(s), found {actual_count}"
    )
    return text.replace(correction.before, correction.after)


def apply_corrections(text: str) -> str:
    for correction in CORRECTIONS:
        text = apply_correction(text, correction)
    return text


def render_skill(skill_root: Path = SKILL_ROOT) -> str:
    rendered = apply_corrections(assemble_template(skill_root))
    assert re.search(r"\{\{[A-Z0-9_]+\}\}", rendered) is None, (
        "rendered SKILL.md still contains template placeholders"
    )
    return rendered


def write_skill(skill_root: Path = SKILL_ROOT, output: Path | None = None) -> Path:
    rendered = render_skill(skill_root)
    target = output or skill_root / "SKILL.md"
    target.parent.mkdir(parents=True, exist_ok=True)
    temp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            newline="\n",
            prefix=f".{target.name}.",
            suffix=".tmp",
            dir=target.parent,
            delete=False,
        ) as handle:
            handle.write(rendered)
            temp_path = Path(handle.name)
        os.replace(temp_path, target)
    finally:
        if temp_path is not None and temp_path.exists():
            temp_path.unlink()
    return target


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="fail if the committed SKILL.md differs from a fresh render",
    )
    args = parser.parse_args(argv)

    try:
        rendered = render_skill()
        target = SKILL_ROOT / "SKILL.md"
        if args.check:
            if not target.is_file():
                print(f"render_skill_md: missing output {target}", file=sys.stderr)
                return 1
            if target.read_text(encoding="utf-8") != rendered:
                print(
                    f"render_skill_md: {target} is stale; rerun this script",
                    file=sys.stderr,
                )
                return 1
            print(f"render_skill_md: up to date ({target})")
            return 0
        written = write_skill()
        print(f"render_skill_md: wrote {written}")
        return 0
    except (AssertionError, KeyError, json.JSONDecodeError, OSError) as error:
        print(f"render_skill_md: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
