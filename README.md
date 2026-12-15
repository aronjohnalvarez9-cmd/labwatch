# HCC Remote

HCC Remote is a cross-platform computer-lab dashboard. One computer runs the master server; each lab computer enrolls once and reconnects automatically. The master can view enrolled computer names and online status, send announcements, and start attended screen-sharing and keyboard/mouse-control sessions.

Remote sessions are never silent: each request must be accepted on the lab computer, and the user chooses the display to share. A separate always-on-top indicator remains visible with a local **Stop sharing** control. Session requests, decisions, and endings are recorded on the master. HCC Remote does not provide file access or arbitrary shell/command execution.

The master can also send a fixed **Lock screen** or **Power off** action to one selected, enrolled computer at a time. The master must confirm each action; shutdown is scheduled 60 seconds ahead on Windows, and action results are recorded in the dashboard. These controls do not enable arbitrary command execution. Screen viewing still requires approval on the lab computer.

## Installers

Tagged GitHub releases build a Windows x64 `.exe` installer and a universal macOS `.dmg` for Intel and Apple Silicon. Installers are produced by the GitHub Actions workflow in `.github/workflows/release.yml`.

To publish a release, push a version tag, for example:

```text
git tag v1.0.0
git push origin v1.0.0
```

The resulting installers will appear as assets on that GitHub release. Windows SmartScreen or macOS Gatekeeper may warn because releases are not code-signed; macOS releases are also not notarized. Signing requires platform-specific developer credentials.

## Setup

1. Install HCC Remote on a computer that will stay powered on and connected to the lab LAN.
2. Open it, choose **Master computer**, and create the administrator account. Use a unique password of at least 12 characters. Save the one-time recovery code shown after setup somewhere secure and separate from your password.
3. Keep the master app open. HCC Remote binds its server to a detected private LAN IPv4 address on port **45821**. Allow inbound TCP traffic on that port and UDP traffic on port **45822** in the master computer’s firewall for the private lab network only. UDP discovery reveals the master’s name and address to other devices on that private network.
4. Share the master address and SHA-256 certificate fingerprint shown in the app with the lab administrator. Use **Copy fingerprint** to copy just the value. Verify it through a trusted channel before entering it on a slave; colons and an optional `SHA-256 fingerprint:` label are accepted.
5. On the master, sign in and generate a one-time pairing code. It expires after five minutes and can enroll only one computer.
6. On each lab PC, install and open HCC Remote and choose **Lab computer**. HCC Remote searches private IPv4 networks for available masters; select one to fill in its address. If none appears, check that both computers are on the same LAN, the master app is open, and UDP port **45822** is allowed on the master firewall, or enter the address manually. Then enter the master’s fingerprint, verified with the lab administrator, pairing code, and optional computer name. Discovery does not verify the master identity or enroll a computer by itself.
7. To help a lab user, sign in on the master and choose **Request screen access** next to an online computer. The lab user must approve the request and select a screen in the operating-system picker before the master can view or control it. The lab user can stop the session at any time from the HCC Remote window or the always-on-top session indicator.

On macOS, grant HCC Remote **Screen Recording** permission to share a display and **Accessibility** permission for remote mouse and keyboard input. On Windows, the user must still approve each session and select a display. No screen or keyboard data is sent before approval. Screen sharing does not include audio.

The master dashboard uses status cards to show enrolled computers and their online state. A card does not display a screen preview unless the lab user has approved an attended session; active screen content appears in the session viewer.

Lock and power-off actions are supported on Windows and macOS lab computers. macOS may require operating-system authorization for locking or shutting down; allow the Automation prompt for System Events if macOS asks. HCC Remote reports a failure if the OS does not allow the requested action. Windows shutdown includes a 60-second delay.

The master starts when its user signs in so enrolled lab computers can reconnect. Each enrolled computer also opens the visible app at user sign-in by default. Both startup settings are configurable in the app. No account or password is shared with lab computers; each enrollment has its own revocable device credential, stored using the operating system’s secure storage.

The master and slave PCs must be able to reach each other on the same local network. The master address displayed in the app is its detected private IPv4 address. If the computer has multiple network adapters, verify that it is the address reachable from the lab PCs. The connection uses a TLS heartbeat every 20 seconds and retries with backoff (up to 30 seconds) after a disconnect; the dashboard refreshes device status every 15 seconds.

If you forget the master password, choose **Forgot password? Recover account** on the sign-in screen and use the recovery code to set a new password. The code works once; recovery invalidates existing sessions. While signed in, you can generate a replacement code from **Account recovery**. Generating a replacement immediately invalidates the previous code. The app stores only a hash of the code. Keep the code private: anyone with it can reset the master password.

## Development

Requirements: Node.js 22.12 or later and npm.

```text
npm install
npm exec -- install-electron
npm test
npm start
```

Build locally on the corresponding platform:

```text
npm run build:win
npm run build:mac
```

Windows builds create an NSIS `.exe`; macOS builds create a universal `.dmg`. GitHub Actions builds each installer on its native operating system.
