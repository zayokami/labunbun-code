# Gamepad and editors

Terminal editors and controller support, including the Emacs key map, DualShock 4/Xbox buttons, touchpad gestures, and rumble signals.

## Editing in the terminal

The tool has three editors. Each one is independent.

| Editor | Command |
|--------|---------|
| Default | None |
| Vim | `/vim [on\|off]`, or `vimMode: true` |
| Emacs | `/emacs [on\|off]`, or `emacsMode: true` |

## Vim marks

| Key | Action |
|-----|--------|
| `m{a-z}` | Set a named mark at the cursor. |
| `'{a-z}` | Jump to the marked line, on its first non-blank. As an operator motion (`d'a`) it works linewise. |
| `` `{a-z} `` | Jump to the marked position exactly. As an operator motion (`` d`a ``) it works characterwise and inclusively. |

Marks also extend a Visual selection (`v` then `'a` / `` `a ``).

## Emacs keys

The Emacs editor has no mode line. Use these keys.

| Key | Action |
|-----|--------|
| `C-a`, `C-e` | Go to the start or the end of the line. |
| `C-f`, `C-b` | Move one character forward or back. |
| `C-n`, `C-p` | Move one line down or up. |
| `C-s` | Start an incremental search forward. Enter accepts the match. `C-g` cancels. |
| `C-r` | Start an incremental search backward. Enter accepts the match. `C-g` cancels. |
| `M-f`, `M-b` | Move one word forward or back. |
| `M-{`, `M-}` | Move back or forward over paragraphs. |
| `M-a`, `M-e` | Move back or forward over sentences. |
| `M-h` | Mark the current paragraph: point at its start, mark at its end. |
| `M-@` | Mark at point and move over the next word. |
| `M-\` | Delete spaces and tabs around point. |
| `C-x h` | Put point at the start of the buffer and mark at the end. |
| `M-C-F` | Jump to the matching bracket. |
| `M-u`, `M-l`, `M-c` | Upcase, downcase, or capitalize one word. |
| `M-t` | Move the word at the point past the next word. A count moves it past that many words. |
| `M-o` | Swap the two characters around the point. This is uemacs's `C-t`, which the watch panel owns here. It does not cross a line break. |
| `C-k` | Kill to the end of the line. |
| `C-w` | Kill the word before the point. |
| `C-d`, `C-h` | Delete one character forward or back. |
| `C-y`, `M-y` | Paste the last kill, or the one before it. |
| `C-SPC` | Set the mark. |
| `M-SPC`, `M-.` | Set the mark. The same command as `C-SPC`. |
| `C-x C-x` | Go to the mark. |
| `C-x C-u`, `C-x C-l` | Upcase or downcase the region. |
| `C-x C-o` | Delete the blank lines around the point. |
| `C-x C-t` | Swap the current line with the previous line. A count moves the previous line past that many lines. A count of zero swaps the lines at the point and the mark. |
| `C-u` | The prefix argument. Its value is `(4)`. Press it again to multiply by 4. |
| `M-1` to `M-9`, `M--` | Set the prefix argument to a number. |
| `M-C-H` | Kill the word before the point. Most terminals cannot send this key. |
| `?` | Show the keys that the engine uses. |

The kill ring has these rules:

- `C-k C-k` joins two lines.
- A backward `C-k` puts the text before the point.
- `M-C-w` joins two kills that were not next to each other.
- A prefix argument makes a delete a kill. `C-u C-d` fills the ring. A `C-d` without a prefix does not.

The engine uses the Emacs rule for words. A boundary is a change of script. `M-f` stops inside CJK text. `foo-bar` is 3 words.

The engine takes this key and does not use it: `M-z`. The engine uses it for nothing. It does not reach the terminal as a character. `C-r` does history search in the other editors; in this editor it starts an incremental search backward, and `C-s` starts one forward. `C-t` and `C-o` are the host's keys: they open the watch panel and the transcript.

## Controllers

> **WARNING**: Do not rest a finger on a button. The tool reads a held button as a press.

A controller can run the session without a keyboard. The tool reads a DualShock 4 over USB or Bluetooth. On Windows, the tool reads an Xbox controller through XInput. Both types can be attached at the same time: a DualShock 4 over USB or Bluetooth, and one or more Xbox controllers through XInput.

The tool reads one controller at a time. It switches to another attached controller when you press a button or the D-pad, move a trigger to half or more, or move a stick past 60 percent of its travel on that controller. Last input wins. If only one controller is attached, the way it controls the session does not change.

A button that is held when another controller becomes active does not switch control back. Release the button and press it again to switch back.

An input that switches controllers does not also run its binding. The tool ignores input from the new controller until all of its controls are neutral. A control is neutral when no button is down, the D-pad is centered, both triggers are below half, both sticks are near the center, and no finger is on the touch surface. Let go and center the controls, then press again to use the controller.

```bash
/gamepad on        # read a controller now, and remember it
/gamepad status    # list each controller and mark the active one
/gamepad switch    # make another attached controller active
/gamepad watch     # show each press as one line
/gamepad list      # list each controller that the OS reports
/gamepad reset     # look for a controller again
/gamepad approve   # ask whether the confirm button can answer a permission dialog
/gamepad rumble    # buzz once
/gamepad           # show the table of buttons and actions
```

Use `--gamepad` to turn the controller on for one run. The flag does not write a setting. Use `--no-gamepad` to turn it off for one run.

`/gamepad status` lists every attached controller. It marks the active one. It shows the transport and the battery of each controller. It also shows the bindings.

`/gamepad switch` changes the active controller. With no argument, it cycles to the next attached controller. `/gamepad switch 2` picks the second controller. The count starts at 1. `/gamepad switch xbox` picks a matching Xbox controller. A part of a controller name or path also picks a matching controller.

Every `/gamepad watch` line names the family, `ds4` or `xbox`, so a switch is visible.

The table gives the DualShock 4 names first. The Xbox name is in brackets. A button does the same action on both controllers.

| Button | Action |
|--------|--------|
| D-pad, left stick | Move in lists, dialogs, and the transcript. |
| Right stick, vertical | Scroll the transcript. |
| `L2` (`LT`), `R2` (`RT`) | Change the repeat rate. The rates are 160 ms and 30 ms. |
| ✕ (`A`) | Confirm. Hold for 600 ms in a permission dialog to always allow. |
| ○ (`B`) | Cancel. Cancel also interrupts a running turn. |
| □ (`X`) | Clear the screen. In the on-screen keyboard, delete one character. |
| △ (`Y`) | Open the command wheel. In the on-screen keyboard, shift. |
| `L1` (`LB`), `R1` (`RB`) | Page back or forward. |
| Options (`Menu`) | Open the transcript browser. |
| Share (`View`) | Open the on-screen keyboard. |
| Touchpad press | Run `/status`. A DualShock 4 only. |
| `L3` (`LS`), `R3` (`RS`) | Open `/model`. Pick the permission mode. |
| PS | Nothing. The OS and Steam use this button. |
| Guide | Nothing. XInput does not report this button. |

A repeat starts after 400 ms. A repeat then happens every 80 ms. `L2` and `R2` change these values.

On a DualShock 4, the lightbar uses the accent color of the theme. It is brighter during a turn. It flashes when a dialog waits. It is red when the battery is low.

A waiting dialog also blinks the lightbar on the controller. The bar turns on for 500 ms. The bar turns off for 500 ms. This is the only state that uses a blink.

An Xbox controller has no lightbar and no touchpad. The tool writes no lightbar packet to it. The battery of an Xbox controller has four levels: empty, low, medium, and full. The status shows this level as a number out of 3.

You can attach more than one Xbox controller. Each controller occupies one XInput slot. Any XInput-compatible controller works, including a third-party controller. The tool names a standard pad as an Xbox controller. It names other XInput device types by their subtype, for example a wheel or an arcade stick.

On a switch, the controller that becomes active gets one short tap, if `rumble` is `true`. If a DualShock 4 was active, it goes dark. An Xbox controller has no lightbar.

The motors have these signals:

| Signal | Meaning |
|--------|---------|
| One short tap | The tool found a controller. |
| One firmer tap | Work started. |
| One long tap | The turn ended. |
| Two short taps | You stopped the turn. |
| The faintest tap | The controller said no. |
| A hard kick, both motors | A dialog needs a decision. |
| Both motors, gently | The battery is low. |

Two signals are not delayed by an earlier signal. They are a waiting dialog and a low battery. Each happens once. Every other signal waits its turn.

### Touchpad

The touchpad is on a DualShock 4 only. It is not a mouse. A finger on it gives a position and a gesture.

| Gesture | Action |
|---------|--------|
| Tap | Confirm, the same as ✕. |
| Drag | Move one step. One step is an eighth of the surface. |
| Two fingers | Page back or forward. |

A tap never holds a button. A gesture lasts one report. Buttons keep the hold.

The hold on the confirm button is 600 ms of reports from the controller. The tool does not count wall-clock time. A controller that stops and starts reports does not keep the age of the press. The hold starts again.

> **NOTE**: A gap of 250 ms with no reports restarts the hold. A gap of 2000 ms with no reports means the controller is gone. The tool then forgets it.

> **NOTE**: A controller that is connected with USB and switched on appears twice. The tool reads one link and writes to both.

> **NOTE**: The tool cannot reliably tell apart two DualShock 4 controllers. If one is on USB and the other is on Bluetooth, the tool reads them as one controller with two links. Their HID collections carry no shared identity. Use the `device` key in the settings to pin one.

```json
{
  "gamepad": {
    "enabled": true,
    "deadzone": 0.25,
    "device": "wireless",
    "rumble": true,
    "lightbar": true,
    "bindings": { "cross": "confirm", "r2": "command:/status", "square": "none" },
    "phrases": ["explain what you just did", "run the tests"]
  }
}
```

The `device` key pins one controller. The tool opens only the first controller that matches. It does not open another controller, so automatic switching is off. The value is a part of the controller name or path. The example value `wireless` matches a controller with `wireless` in its name or path.

The keys `rumble` and `lightbar` both have the value `true` by default. Set a key to `false` to stop that part of the controller from working.

> **WARNING**: `allowApprove` has the value `false` by default. With it off, the confirm button does not answer a permission dialog. Only a user-tier settings file can set `gamepad`.

`node-hid` is an optional dependency. The tool works without it. An Xbox controller on Windows does not use it. Use `/gamepad on` to see the command that installs it.

> **NOTE**: XInput is a Windows component. On other systems, the tool does not support an Xbox controller yet.
