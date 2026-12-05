# Hand off to Terminal: which terminal apps work

`tb-streamer handoff setup` lets a handoff open a terminal app on the Mac.
This page lists what is supported, what is not, and why.
The endpoint is in [../api-reference.md](../api-reference.md).

## Platforms

| Platform | Handoff |
|---|---|
| macOS | Supported. |
| Linux | Not supported. The streamer reads no handoff config and `/api/info` omits `handoff`. A tmux server started under systemd lives in the service's cgroup and dies with the next service restart. |
| Windows | Not supported, for the same reason (`readHandoffConfig` returns null off macOS). The launch code is also macOS-only: it runs `open -na` and `osascript`, and Windows has no tmux. Windows Terminal, PowerShell and cmd are not wired in. |

On an unsupported platform `tb-streamer handoff setup` exits with "Hand off to Terminal is macOS-only for now", and the phone hides the action.

## Supported terminal apps (macOS)

Each app is found at the path below; one installed elsewhere, such as `~/Applications`, is not found and does not appear in the picker.
All but Terminal are started as `open -na <app> --args …`, and the command they run is `/bin/zsh -lc '<line>'`, so the login shell supplies your PATH.

| Config value | App | Path | Run-a-command form after `--args` |
|---|---|---|---|
| `ghostty` | Ghostty | `/Applications/Ghostty.app` | `-e <cmd>` |
| `terminal` | Terminal | `/System/Applications/Utilities/Terminal.app` | AppleScript `do script` through `osascript` |
| `alacritty` | Alacritty | `/Applications/Alacritty.app` | `-e <cmd>` |
| `kitty` | kitty | `/Applications/kitty.app` | `<cmd>` (positional) |
| `wezterm` | WezTerm | `/Applications/WezTerm.app` | `start -- <cmd>` |
| `rio` | Rio | `/Applications/Rio.app` | `-e <cmd>` |

The forms come from each app's CLI documentation.
Tests check the arguments passed to `open`; none of them has been run against a real window of each app, so try yours after setup.

## Not supported

As far as we know, and none of these was tried:

| App | Why |
|---|---|
| iTerm2 | Runs a command in a new window only through AppleScript; that recipe is not written. It is the likeliest next addition. |
| Warp | No documented way to open a window running a given command. |
| Hyper, Tabby | Electron apps with no command-line way to run a command in a new window. |
| Terminals inside VS Code, Zed, JetBrains | Not standalone apps; each would need its own integration. |
| Any app not listed above | Add it to `TERMINAL_APPS` and `HANDOFF_TERMINALS` and give it a launch form. |

The same text is shown by the last entry of the setup picker, **Why isn't my terminal listed?**, which explains and asks again without changing the config.

## With and without tmux

- **tmux installed:** the agent resumes in tmux session `threadbase`. The terminal app is optional and opens only when the phone asks. Any terminal, supported or not, can attach with `tmux attach -t threadbase`.
- **No tmux:** the config has `tmuxPath: null` and a terminal app is required, since it is the only place the agent can run. A launch is checked by a pid file the wrapper shell writes before `exec`: no pid within 10 s, or a process gone after 1 s, is a 500 `HANDOFF_LAUNCH_FAILED`. The streamer cannot later bind or read that window, and the phone gets no `attachCommand`.
- **Neither:** setup exits with an error and handoff stays off.

An unsupported terminal with tmux installed therefore still works through the tmux-only option; with no tmux it does not work at all.
