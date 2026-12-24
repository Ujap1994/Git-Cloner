# Git Cloner 3.7.2

![Git Cloner](https://raw.githubusercontent.com/Ujap1994/Git-Cloner/v3.7.2/build/icon.svg)

Git Cloner 3.7.2 makes the program update fix from 3.7.1 work on macOS 27.

## Fixed

- **Closed programs are recognized on macOS 27.** Some programs keep a background process running after their window is closed, for example an MCP server that an AI app starts and keeps open. Version 3.7.1 was meant to ignore such processes, but macOS 27 prints the list of open applications in a different format. Git Cloner could not read it, treated the program as open to be safe, showed **Program running · update after it quits** and never installed the update. Both formats are understood now.

Only a program with a window, Dock or menu bar icon holds back an update. A background process keeps running during the update and uses the new version once it is started again, for example after the AI app is restarted. If macOS does not provide a usable list of open applications, the program still counts as running and is left alone. On Windows, such a background process still has to end first, because Windows does not allow the files of a running program to be replaced.

## Tests

- The detection is tested with the line formats of current and older macOS versions.
- A native macOS test replaces a signed program while a background process from it is running.

## Updating

Install 3.7.2 over the existing version. Settings, sources and backups are preserved, and updates that are already waiting are installed automatically unless another update policy is selected. Git Cloner's own updates remain notification-only. macOS release packages use ad-hoc signing without notarization; verify downloads using `SHA256SUMS.txt`.

All features of the 3.7 series are described in the [3.7.0 release notes](https://github.com/Ujap1994/Git-Cloner/releases/tag/v3.7.0) and the [complete illustrated guide](https://github.com/Ujap1994/Git-Cloner/blob/v3.7.2/docs/GUIDE.md). MIT licensed, without warranty.
