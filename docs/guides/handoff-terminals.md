# Hand off to Terminal: which terminal apps work

`tb-streamer handoff setup` lets a handoff open a terminal app on the Mac.
This page lists what is supported, what is not, and why.
The endpoint is in [../api-reference.md](../api-reference.md).

## Platforms

| Platform | Handoff |
|---|---|
| macOS | Supported, with or without tmux. |
| Windows | Supported without tmux: the agent runs straight in a new terminal window. See below. |
| Linux | Not supported. The streamer reads no handoff config and `/api/info` omits `handoff`. A tmux server started under systemd lives in the service's cgroup and dies with the next service restart. |

On Linux `tb-streamer handoff setup` exits with "macOS and Windows only for now", and the phone hides the action.

## Windows

Windows has no native tmux, so setup never offers it, and a `tmuxPath` in the config is ignored: the config reads as off unless it names a Windows terminal.

| Config value | Terminal | Found by | Launch |
|---|---|---|---|
| `wt` | Windows Terminal | `wt.exe` on PATH | `wt.exe -w new powershell.exe -NoProfile -EncodedCommand <script>` |
| `console` | Console window (conhost) | `cmd.exe` on PATH | `cmd.exe /d /c start "" powershell.exe -NoProfile -EncodedCommand <script>` |

The script is passed as base64 UTF-16, so paths and arguments need no quoting for `cmd`, `wt` or PowerShell.
It writes `$PID` to a pid file, sets the working directory and runs the agent as its child (`& '<agent>' '<args>'`).
The same pid check as on macOS then applies: no pid within 10 s, or the process gone after 1 s, is a 500 `HANDOFF_LAUNCH_FAILED`.
The agent's `.cmd` shims, such as an npm global install, work because PowerShell runs them.

**Not tested on a real Windows machine.**
The tests check the arguments passed to `wt.exe` and `cmd.exe` and the decoded script; nothing has run the window.
Two things to try first: that `wt.exe` (an app execution alias) is found from the service's environment, and that stopping the streamer's own agent (SIGINT, then SIGKILL) frees the conversation on Windows as it does on macOS.
Git Bash, ConEmu, Cmder, Alacritty, WezTerm and kitty on Windows are not wired in.

## Supported terminal apps (macOS)

Each app is found at the path below or in `~/Applications`; one installed anywhere else is not found and does not appear in the picker.
All but Terminal and iTerm2 are started as `open -na <app> --args …`, and the command they run is `/bin/zsh -lc '<line>'`, so the login shell supplies your PATH.

| Config value | App | Path | Run-a-command form after `--args` |
|---|---|---|---|
| `ghostty` | Ghostty | `/Applications/Ghostty.app` | `-e <cmd>` |
| `terminal` | Terminal | `/System/Applications/Utilities/Terminal.app` | AppleScript `do script` through `osascript` |
| `alacritty` | Alacritty | `/Applications/Alacritty.app` | `-e <cmd>` |
| `kitty` | kitty | `/Applications/kitty.app` | `<cmd>` (positional) |
| `wezterm` | WezTerm | `/Applications/WezTerm.app` | `start -- <cmd>` |
| `rio` | Rio | `/Applications/Rio.app` | `-e <cmd>` |
| `iterm2` | iTerm2 | `/Applications/iTerm.app` | AppleScript `create window with default profile command` through `osascript` |

The forms come from each app's CLI documentation.
Tests check the arguments passed to `open`; none of them has been run against a real window of each app, so try yours after setup.

## Not supported

As far as we know, and none of these was tried:

| App | Why |
|---|---|
| Warp | No documented way to open a window running a given command. |
| Hyper, Tabby | Electron apps with no command-line way to run a command in a new window. |
| Terminals inside VS Code, Zed, JetBrains | Not standalone apps; each would need its own integration. |
| Any app not listed above | Add it to `TERMINAL_APPS` and `HANDOFF_TERMINALS` and give it a launch form. |

The same text is shown by the last entry of the setup picker, **Why isn't my terminal listed?**, which explains and asks again without changing the config.

## With and without tmux

- **tmux installed:** the agent resumes in tmux session `threadbase`. The terminal app is optional and opens only when the phone asks. Any terminal, supported or not, can attach with `tmux attach -t threadbase`.
- **No tmux:** the config has `tmuxPath: null` and a terminal app is required, since it is the only place the agent can run. A launch is checked by a pid file the wrapper shell writes before `exec`: no pid within 10 s, or a process gone after 1 s, is a 500 `HANDOFF_LAUNCH_FAILED`. The streamer cannot later bind or read that window, and the phone gets no `attachCommand`.
- **Neither:** setup exits with an error and handoff stays off.
- **Windows:** always the no-tmux mode.

An unsupported terminal with tmux installed therefore still works through the tmux-only option; with no tmux it does not work at all.
