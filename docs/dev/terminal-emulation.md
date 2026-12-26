# Terminal emulation profiles

The TUI normally targets modern terminals (xterm-256color, kitty, iTerm, Windows
Terminal). Some sessions run inside older emulations or constrained hosts whose
`TERM` advertises only VT100+/VT220/X11R6-xterm capabilities. Those terminals
may ignore or misrender modern sequences, echo terminal queries as garbage, or
lack colour and Unicode box drawing.

## Detection and override

`packages/tui/src/terminal-profile.ts` resolves one immutable capability object
at startup:

1. `--terminal-type <profile>` (`--terminal-type` wins for the run)
2. `LABUNBUN_TERM`
3. `TERM`
4. otherwise the modern `auto` profile

Accepted profile ids: `auto`, `vt100+`, `vt220`, `xterm-r6`, `xterm`. Common
aliases (`vt100`, `vt200`, `vt220-8bit`, `xterm-old`, `xterm-color`) map to the
same profiles. `xterm-256color`, `screen`, `tmux`, and unknown modern names stay
on `auto` so existing kitty/colour behaviour is unchanged.

`/doctor` prints the resolved profile and where it came from
(`--terminal-type`, `LABUNBUN_TERM`, `TERM`, or default).

## Capabilities

| Profile | Colour | Alternate screen | Cursor hide | DEC 2026 | Bracketed paste | Kitty | Title | Queries | Unicode chrome |
|---|---|---|---|---|---|---|---|---|---|
| `auto` | truecolor | DEC 1049 | yes | yes | yes | auto | yes | yes | yes |
| `vt100+` | none | none | no | no | no | no | no | no | ASCII |
| `vt220` | none | none | yes | no | no | no | no | no | ASCII |
| `xterm-r6` | 8 colours | DEC 47 | yes | no | no | no | no | no | ASCII |
| `xterm` | 16 colours | DEC 1049 | yes | no | yes | no | yes | yes | Unicode |

The table lives in `terminal-profile.ts`; legacy capabilities are intentionally
conservative because sending an unsupported sequence produces visible garbage,
while omitting an optional feature only loses a nicety.

## Output path

There are two layers:

- **Semantic projection** — `terminal-theme.ts` projects theme colour tokens to
  the profile palette (or clears them for monochrome profiles) and replaces
  decorative `ThemeMarks` with ASCII. `terminal-glyphs.ts` supplies ASCII
  spinner, transcript dots, result lead, battery cells, heatmap levels, and
  border style. `TerminalScreen`/`StyleTable` accept capabilities directly so
  cell-grid frames get quantized SGR, DEC 47 or no alternate screen, and no
  synchronised-output markers.
- **Stream filter** — `terminal-output.ts` wraps stdout in the interactive
  path. It rewrites SGR colours/attributes for the profile, maps DEC 1049 to
  DEC 47 or drops it, strips unsupported DEC private modes (2004, 2026, kitty,
  mouse, cursor visibility), strips unsupported OSC (title, notifications,
  hyperlinks, clipboard), drops terminal queries on profiles that cannot answer
  them, and buffers incomplete sequences across writes.

Direct chrome writers are capability-aware too: `TerminalTitle` skips OSC title
writes, `notificationSequence` respects `bel`/`none`/`osc9`, `detect-appearance`
skips OSC 11/DA1 probes when `queries` is false, and `clearScreenFor` drops the
scrollback erase (`CSI 3J`) on legacy profiles. The existing ConPTY write
chunker remains below the filter.

## Input path

`terminal-input.ts` normalizes legacy input before Ink parses it:

- 8-bit C1 controls (`0x9B`, `0x8F`, `0x9D`) become 7-bit ESC forms.
- VT keypad Enter and numeric keypad SS3 sequences map to their typed
  characters / Enter.
- Partial escape sequences are held across chunks.
- Modern kitty keypad normalization is preserved for `auto`.

Ink already recognises the standard CSI/SS3 cursor, Home/End, Insert/Delete,
PageUp/PageDown, F1–F12, Tab and Shift+Tab sequences these profiles emit.
Bracketed paste is disabled on profiles without it; a plain paste is delivered
as ordinary input and multi-line paste may submit line by line, which is a
documented limitation of those terminals.

## Tests

- `packages/tui/test/terminal-profile.test.ts` — detection, aliases, precedence,
  theme colour parsing/quantization, glyph fallback.
- `packages/tui/test/terminal-output.test.ts` — SGR rewriting, protocol/OSC
  filtering, DEC 47 translation, chunk boundaries, and stream wrapper behavior.
- `packages/tui/test/terminal-compat.test.ts` — cell-grid renderer capabilities,
  legacy input normalization, clear-screen/notification fallbacks, query skip.
- `packages/tui/test/terminal-emulation-repl.test.tsx` — mounts the real REPL
  under vt220/xterm-r6 and checks ASCII chrome, projected colours and the
  legacy clear sequence.
- `packages/coding-agent/test/terminal-type.test.ts` — CLI parsing/validation.
- `scripts/terminal-compat-smoke.py` — real PTY/ConPTY smoke run of the binary
  for every profile (`python scripts/terminal-compat-smoke.py`; Windows needs
  `pywinpty`, POSIX uses the standard-library `pty` module). CI runs it on
  `ubuntu-latest`, `macos-latest`, and `windows-latest` in the `terminal-smoke`
  job, compiling the platform binary first and installing `pywinpty` only on
  Windows.
