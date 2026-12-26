#!/usr/bin/env python3
"""Real PTY/ConPTY smoke test for the terminal emulation profiles.

Runs the real interactive binary (or the source entry point when no binary is
built) under a pseudo terminal for vt100+, vt220, xterm-r6, xterm and auto.
Verifies that startup reaches the prompt, that legacy profiles emit no modern
sequences or Unicode chrome, that Ctrl+L uses the legacy clear path, that a
resize keeps the process alive, and that /exit leaves cleanly.

Usage:
  python scripts/terminal-compat-smoke.py [--binary PATH] [--profiles vt220,xterm-r6]

Windows needs the optional `pywinpty` package; POSIX uses the standard library
`pty` module. No API keys are needed and no network request is made.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PROFILES = {
    "vt100+": "vt100+",
    "vt220": "vt220",
    "xterm-r6": "xterm-r6",
    "xterm": "xterm",
    "auto": "xterm-256color",
}
LEGACY = {"vt100+", "vt220", "xterm-r6", "xterm"}
ASCII_PROFILES = {"vt100+", "vt220", "xterm-r6"}
FORBIDDEN_LEGACY = [
    ("RGB SGR", re.compile(r"\x1b\[[0-9;]*38;2;"), LEGACY),
    ("background RGB SGR", re.compile(r"\x1b\[[0-9;]*48;2;"), LEGACY),
    ("DEC 1049 alternate screen", re.compile(r"\x1b\[\?1049[hl]"), ASCII_PROFILES),
    ("bracketed paste", re.compile(r"\x1b\[\?2004[hl]"), ASCII_PROFILES),
    ("synchronized output", re.compile(r"\x1b\[\?2026[hl]"), LEGACY),
    ("kitty query", re.compile(r"\x1b\[\?u"), LEGACY),
    ("kitty enable", re.compile(r"\x1b\[[>][0-9;]*u"), LEGACY),
    ("OSC title", re.compile(r"\x1b\]0;"), ASCII_PROFILES),
    (
        "modern chrome",
        re.compile("[\u256d\u256e\u2570\u256f\u25cf\u23bf\u280b\u2809\u28b9\u28b8\u28bc\u28b4\u28a6\u28a7\u28c7\u28cf\u25ae\u25af\u276f]"),
        ASCII_PROFILES,
    ),
]

ANSI_ESCAPE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)")


def plain(text: str) -> str:
    return ANSI_ESCAPE.sub("", text)


class Screen:
    """One running process behind a PTY, with a reader thread and a buffer."""

    def __init__(self, argv: list[str], env: dict[str, str], rows: int = 40, cols: int = 120) -> None:
        self.argv = argv
        self.env = env
        self.rows = rows
        self.cols = cols
        self.buffer = bytearray()
        self.lock = threading.Lock()
        self.closed = False
        self._winpty = None
        self._proc = None
        self._master = None
        self._reader = None

    def start(self) -> None:
        if sys.platform == "win32":
            try:
                import winpty  # type: ignore
            except ImportError as error:
                raise RuntimeError("pywinpty is required on Windows: python -m pip install pywinpty") from error
            self._winpty = winpty.PtyProcess.spawn(
                self.argv,
                cwd=str(REPO),
                env=self.env,
                dimensions=(self.rows, self.cols),
            )
        else:
            import pty
            import fcntl
            import struct
            import termios

            master, slave = pty.openpty()
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", self.rows, self.cols, 0, 0))
            self._proc = subprocess.Popen(
                self.argv,
                cwd=str(REPO),
                env=self.env,
                stdin=slave,
                stdout=slave,
                stderr=slave,
                close_fds=True,
            )
            os.close(slave)
            self._master = master
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _append(self, data: bytes) -> None:
        with self.lock:
            self.buffer.extend(data)

    def _read_loop(self) -> None:
        if sys.platform == "win32":
            while not self.closed:
                try:
                    chunk = self._winpty.read(4096)
                except (EOFError, OSError, ValueError):
                    break
                if not chunk:
                    time.sleep(0.02)
                    continue
                if isinstance(chunk, str):
                    chunk = chunk.encode("utf-8", "replace")
                self._append(chunk)
                if not self.is_alive():
                    break
        else:
            while not self.closed:
                try:
                    chunk = os.read(self._master, 4096)
                except OSError:
                    break
                if not chunk:
                    break
                self._append(chunk)
                if self._proc.poll() is not None:
                    break

    def is_alive(self) -> bool:
        if self._winpty is not None:
            try:
                return bool(self._winpty.isalive())
            except Exception:  # noqa: BLE001 - the process may have closed
                return False
        return self._proc is not None and self._proc.poll() is None

    def text(self) -> str:
        with self.lock:
            return bytes(self.buffer).decode("utf-8", "replace")

    def mark(self) -> int:
        with self.lock:
            return len(self.buffer)

    def since(self, mark: int) -> str:
        with self.lock:
            return bytes(self.buffer[mark:]).decode("utf-8", "replace")

    def send(self, data: str) -> None:
        if self._winpty is not None:
            self._winpty.write(data)
        else:
            os.write(self._master, data.encode("utf-8"))

    def resize(self, rows: int, cols: int) -> None:
        self.rows, self.cols = rows, cols
        if self._winpty is not None:
            self._winpty.setwinsize(rows, cols)
        else:
            import fcntl
            import struct
            import termios

            fcntl.ioctl(self._master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def wait_for(self, predicate, timeout: float = 15.0) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if predicate():
                return True
            if not self.is_alive():
                # Drain whatever the reader thread has already collected.
                time.sleep(0.05)
                return predicate()
            time.sleep(0.05)
        return False

    def wait_exit(self, timeout: float = 5.0) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if not self.is_alive():
                return True
            time.sleep(0.05)
        return not self.is_alive()

    def stop(self) -> None:
        self.closed = True
        try:
            if self._winpty is not None:
                if self.is_alive():
                    self._winpty.terminate(force=True)
            elif self._proc is not None:
                if self._proc.poll() is None:
                    self._proc.terminate()
                    try:
                        self._proc.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        self._proc.kill()
                if self._master is not None:
                    try:
                        os.close(self._master)
                    except OSError:
                        pass
        except Exception:  # noqa: BLE001 - cleanup is best effort
            pass


def command_for(binary: str | None) -> list[str]:
    if binary:
        return [str(Path(binary).resolve())]
    if sys.platform == "win32":
        candidate = REPO / "dist" / "labunbun-x64.exe"
        if candidate.exists():
            return [str(candidate)]
        fallback = REPO / "dist" / "labunbun-Windows.exe"
        if fallback.exists():
            return [str(fallback)]
    else:
        for name in ("labunbun-Linux", "labunbun"):
            candidate = REPO / "dist" / name
            if candidate.exists():
                return [str(candidate)]
    bun = shutil.which("bun") or str(Path.home() / ".bun" / "bin" / ("bun.exe" if sys.platform == "win32" else "bun"))
    if not Path(bun).exists():
        raise RuntimeError("no built binary found and bun is not available")
    return [bun, "run", str(REPO / "packages" / "coding-agent" / "src" / "main.ts")]


def make_home() -> Path:
    home = Path(tempfile.mkdtemp(prefix="lbb-terminal-smoke-"))
    settings_dir = home / ".labunbun"
    settings_dir.mkdir(parents=True)
    (settings_dir / "settings.json").write_text(
        json.dumps({"model": "openai/gpt-6.3-astra", "theme": "dark", "modelDiscovery": False}),
        encoding="utf-8",
    )
    return home


def env_for(home: Path, term: str) -> dict[str, str]:
    env = dict(os.environ)
    env.update(
        {
            "USERPROFILE": str(home),
            "HOME": str(home),
            "APPDATA": str(home / "AppData" / "Roaming"),
            "LOCALAPPDATA": str(home / "AppData" / "Local"),
            "TERM": term,
        }
    )
    # The smoke runs under a real PTY, even when the runner sets CI. Ink treats
    # CI as a request for non-interactive output and would never draw a live
    # prompt on the pty, so the child must not inherit that signal.
    for key in (
        "CI",
        "CONTINUOUS_INTEGRATION",
        "GITHUB_ACTIONS",
        "NO_COLOR",
        "COLORTERM",
        "TERM_PROGRAM",
        "LABUNBUN_TERM",
    ):
        env.pop(key, None)
    return env


def run_profile(profile: str, argv: list[str]) -> None:
    home = make_home()
    term = PROFILES[profile]
    env = env_for(home, term)
    screen = Screen([*argv, "--terminal-type", profile], env)
    try:
        screen.start()
        ready = screen.wait_for(
            lambda: "LaBunbun Code" in plain(screen.text())
            and "Type a message, or / for commands" in plain(screen.text()),
            20.0,
        )
        if not ready:
            raise AssertionError(f"{profile}: prompt did not appear\n--- output tail ---\n{screen.text()[-1200:]}")
        if profile in LEGACY:
            current = screen.text()
            for label, pattern, applies in FORBIDDEN_LEGACY:
                if profile not in applies:
                    continue
                match = pattern.search(current)
                if match:
                    raise AssertionError(f"{profile}: startup emitted forbidden {label}: {match.group(0)!r}")
        # Ctrl+L must clear the screen using the legacy-safe sequence.
        clear_mark = screen.mark()
        screen.send("\x0c")
        cleared = screen.wait_for(lambda: "\x1b[2J" in screen.since(clear_mark), 5.0)
        if not cleared:
            raise AssertionError(f"{profile}: Ctrl+L did not emit a screen clear")
        clear_output = screen.since(clear_mark)
        # Legacy terminals lack 3J and some print it literally; the modern
        # auto profile intentionally clears scrollback on non-ConPTY terminals
        # (Windows ConPTY omits it there), so only legacy profiles forbid it.
        if profile in LEGACY and "\x1b[3J" in clear_output:
            raise AssertionError(f"{profile}: Ctrl+L emitted the scrollback erase 3J")
        # A resize must keep the session alive and repaint.
        resize_mark = screen.mark()
        screen.resize(50, 100)
        screen.wait_for(lambda: "Type a message, or / for commands" in plain(screen.since(resize_mark)), 5.0)
        time.sleep(0.5)
        if not screen.is_alive():
            raise AssertionError(f"{profile}: exited after terminal resize")
        # /exit leaves cleanly. Type it and send Enter after the suggestion list
        # has had a tick to open, matching how a person confirms the command.
        screen.send("/exit")
        time.sleep(0.25)
        screen.send("\r")
        if not screen.wait_exit(8.0):
            raise AssertionError(f"{profile}: /exit did not terminate the process\n--- tail ---\n{screen.text()[-800:]}")
        print(f"ok {profile} (TERM={term})")
    finally:
        screen.stop()
        shutil.rmtree(home, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Real PTY smoke test for terminal emulation profiles")
    parser.add_argument("--binary", help="path to the labunbun executable")
    parser.add_argument(
        "--profiles",
        default="vt100+,vt220,xterm-r6,xterm,auto",
        help="comma-separated profile ids (default: vt100+,vt220,xterm-r6,xterm,auto)",
    )
    args = parser.parse_args()
    profiles = [item.strip() for item in args.profiles.split(",") if item.strip()]
    unknown = [item for item in profiles if item not in PROFILES]
    if unknown:
        print(f"unknown profile(s): {', '.join(unknown)}", file=sys.stderr)
        return 2
    argv = command_for(args.binary)
    failed = 0
    for profile in profiles:
        try:
            run_profile(profile, argv)
        except Exception as error:  # noqa: BLE001 - report each profile independently
            failed += 1
            print(f"FAIL {profile}: {error}", file=sys.stderr)
    if failed:
        print(f"\n{failed} profile(s) failed", file=sys.stderr)
        return 1
    print("\nall terminal profiles passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
