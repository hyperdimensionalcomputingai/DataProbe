# Install DataProbe

Download the installer for your computer from the
[latest DataProbe release](https://github.com/hyperdimensionalcomputingai/DataProbe/releases/latest).
Each file name includes the version, so you can tell which build you have, for example
`DataProbe-0.2.0-macos-arm64.dmg`.

| Computer | Download | Install |
| --- | --- | --- |
| Mac with Apple silicon, macOS 11 or later | `DataProbe-<version>-macos-arm64.dmg` | Open the DMG and drag **DataProbe** into **Applications**. Intel Macs are not supported. |
| Windows 10 or 11, x64 | `DataProbe-<version>-windows-x64-setup.exe` | Run the installer. It installs DataProbe for your user account and downloads Microsoft's WebView2 runtime if it is missing. |
| Ubuntu 22.04 or later, or a compatible Debian-based Linux, x64 | `DataProbe-<version>-linux-x64.deb` | Run `sudo apt install ./DataProbe-<version>-linux-x64.deb` in the folder you downloaded it to. |
| Other Linux distributions, x64 | `DataProbe-<version>-linux-x64.AppImage` | Run `chmod +x ./DataProbe-<version>-linux-x64.AppImage`, then open the file. Some distributions need FUSE 2 installed first. |

!!! warning "Mac users: macOS blocks DataProbe the first time you open it"
    DataProbe isn't notarized by Apple yet, so the first launch shows **"DataProbe" Not Opened**. This is
    expected. Click **Done**, not **Move to Trash**, then allow it once in **System Settings** →
    **Privacy & Security** → **Open Anyway**. See [macOS](#macos) below for each step.

You don't need Docker, Python, Rust or Node to run DataProbe.

## Open DataProbe the first time

The macOS and Windows installers aren't signed by a verified publisher yet. The first time you open
DataProbe, your system warns you about it. Approve DataProbe once, as below. Don't turn off Gatekeeper or
SmartScreen for your whole system to do this.

### macOS

1. Open **DataProbe** from **Applications**. macOS shows **"DataProbe" Not Opened**: *Apple could not
   verify "DataProbe" is free of malware that may harm your Mac or compromise your privacy.* Click **Done**.
   Don't click **Move to Trash**.
2. Open **System Settings** → **Privacy & Security** and scroll down to **Security**. Next to
   *"DataProbe" was blocked to protect your Mac*, click **Open Anyway**.
3. In the dialog that follows, click **Open Anyway** again, then enter your password or use Touch ID.
   Later launches open normally.

The **Open Anyway** button appears only for about an hour after step 1. If you don't see it, open
DataProbe again and repeat.

### Windows

1. Your browser may warn that the installer *isn't commonly downloaded*. In Microsoft Edge, click **…** →
   **Keep**, then **Show more** → **Keep anyway**. Other browsers have a similar **Keep** option.
2. Run the installer. Microsoft Defender SmartScreen shows **Windows protected your PC**. Click
   **More info**.
3. Check that **App** shows `DataProbe-<version>-windows-x64-setup.exe` and **Publisher** shows
   *Unknown publisher*, then click **Run anyway**.

### Linux

The DEB and AppImage open without an extra approval step.

## Check your download

Each release includes `SHA256SUMS.txt`, with one line per installer. Compute your file's SHA-256 and compare it
with that file's line:

- macOS: `shasum -a 256 DataProbe-<version>-macos-arm64.dmg`
- Linux: `sha256sum DataProbe-<version>-linux-x64.deb`
- Windows PowerShell: `Get-FileHash .\DataProbe-<version>-windows-x64-setup.exe -Algorithm SHA256`

A matching checksum shows that your file is the one published in the release. It doesn't verify who
published it.

## Update DataProbe

Quit DataProbe, then download and install the newer release the same way. DataProbe keeps your settings,
saved mappings and projects in a separate workspace folder, so updating doesn't remove them:

- macOS and Linux: `~/.config/dataprobe/`
- Windows: `%LOCALAPPDATA%\HDC Labs\DataProbe\`

Your Lance datasets stay where they are. DataProbe never changes them.

## Open the demo

Launch **DataProbe** and choose **Explore demo**. The demo uses synthetic records stored on your computer.
Continue to [Getting started](getting-started.md#try-the-built-in-demo) to run your first query and open your
own Lance tables.
