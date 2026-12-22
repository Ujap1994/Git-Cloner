# Git Cloner 3.7.1

![Git Cloner](https://raw.githubusercontent.com/Ujap1994/Git-Cloner/v3.7.1/build/icon.svg)

Git Cloner 3.7.1 fixes program updates on macOS that kept waiting although the program was already closed.

## Fixed

- **Closed programs are recognized on macOS.** Some programs keep a background process running after their window is closed. SolidCraft, for example, provides an MCP server that Claude, Cursor, Codex and other AI apps start and keep open. Git Cloner took this process for the open program, showed **Program running · update after it quits** and never installed the update. Only a program with a window, Dock or menu bar icon holds back an update now.
- **Busy files show their real cause.** On macOS and Linux, a busy file or a disk image that is still mounted during installation is reported as an installation error instead of a running program.

A background process keeps running during the update and uses the new version once it is started again, for example after the AI app is restarted. If macOS does not provide a usable list of open applications, the program still counts as running and is left alone. On Windows, such a background process still has to end first, because Windows does not allow the files of a running program to be replaced.

## Updating

Install 3.7.1 over the existing version. Settings, sources and backups are preserved, and updates that are already waiting are installed automatically unless another update policy is selected. Git Cloner's own updates remain notification-only. macOS release packages use ad-hoc signing without notarization; verify downloads using `SHA256SUMS.txt`.

All features of the 3.7 series are described in the [3.7.0 release notes](https://github.com/Ujap1994/Git-Cloner/releases/tag/v3.7.0) and the [complete illustrated guide](https://github.com/Ujap1994/Git-Cloner/blob/v3.7.1/docs/GUIDE.md). MIT licensed, without warranty.
