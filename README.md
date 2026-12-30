# CalcNote

Inline calculator for **Obsidian** with a live ghost preview: as you type an expression, a dimmed result appears to the right of the cursor, and you can commit it into your note with **`==`** or the **right arrow key (`→`)**.

```text
153+45            →  dimmed preview =198 (press → or ==)
153+45==          →  153+45=198 (written into the note)
1000 - 15%==      →  1000 - 15%=850
20% of 450==      →  20% of 450=90
Groceries: 12.5*4== →  Groceries: 12.5*4=50
```

Works on **desktop** and **mobile** with zero external dependencies. It stays out of the way of dates (`2026-11-29`), times (`14:30`), ranges (`10-15`), Markdown highlights (`==text==`), tables, code blocks, frontmatter, LaTeX math, and auto-pair plugins. A single `Ctrl+Z` (`Cmd+Z`) undoes the inserted answer.

The interface follows Obsidian's language: English by default, Russian when Obsidian is set to Russian.

---

## Features

| Input | Result | Supported syntax |
| --- | --- | --- |
| `153+45==` | `153+45=198` | Arithmetic `+`, `-`, `−`, `*`, `×`, `·`, `/`, `÷` |
| `153 + 45 ==` | `153 + 45 = 198` | Preserves spacing style around `=` |
| `12,5 + 0,25==` | `12,5 + 0,25=12,75` | Dot and comma decimals, IEEE-754 noise cleanup (`0.1+0.2=0.3`) |
| `35 000 + 4 500==` | `35 000 + 4 500=39500` | Spaces and `_` in large numbers, currency symbols (`$`, `€`, `£`, `₽`, `¥`) |
| `1000 + 15%==` / `1000 - 20%==` | `1150` / `800` | Calculator-style percentage markups and discounts |
| `20% of 450==` / `15% от 2400==` | `90` / `360` | Percentage of a number (`of`, `от`, `* 15%`) |
| `2^10 + √144==` | `2^10 + √144=1036` | Powers (`^`, `**`), roots (`√`, `sqrt`), modulo (`mod`) |
| `2(3+4)==`, `sin(30°)==` | `14`, `0.5` | Implicit multiplication, degrees `°`, `pi` / `π` |
| `avg(10, 20, 30)==` | `avg(10, 20, 30)=20` | Functions: `sum`, `avg`, `round`, `floor`, `ceil`, `min`, `max`, `abs`, `ln`, `log` |
| `- Tickets: 1500+450==` | `- Tickets: 1500+450=1950` | Works inline after prose, list items, task checkboxes, blockquotes, and table cells |
| `153+45=198+10==` | `153+45=198+10=208` | Chained calculations and instant recalculation of edited expressions |

## Commands

- **Evaluate expression on line or in selection** — evaluates the formula on the current line without typing `==`, recalculates an edited expression (`153+50=198` → `153+50=203`), or evaluates every line in a multi-line selection.
- **Sum numbers across selected lines** — sums the results or numbers across selected budget/list lines and appends a `Total: ...` line below.
- **Toggle automatic inline evaluation** — quickly enables or disables live evaluation.

## Settings

In **Settings → CalcNote** you can configure:
- ghost preview (`while typing and after =`, `only after =`, or `off`);
- accepting the ghost preview with the right arrow key (`→`);
- trigger sequence (`==`, `===`, or `=>`);
- output format (`153+45=198` or answer-only `198`);
- spaces around `=`, decimal separator (`auto`, `.`, `,`), maximum decimal places, and thousands separator;
- ignoring code blocks, YAML frontmatter, and LaTeX math;
- an interactive sandbox for testing expressions right in settings.

## Installation

Install **CalcNote** from **Settings → Community plugins → Browse** in Obsidian, or copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/calcnote/` and enable the plugin.

## Tests

```bash
node tests/calcnote.test.cjs
```

Русское описание — [README.ru.md](README.ru.md).

## License

[MIT](LICENSE)
