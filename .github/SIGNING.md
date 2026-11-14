# Release signing setup

QuickArc's updater must be verifiable before the app will install an update. The
public key is committed in `src-tauri/tauri.conf.json`; the private key never is.

## Updater key

A signing keypair has been generated in the local, git-ignored `.tauri/` folder.

1. Open `.tauri/quickarc-updater.key`.
2. In GitHub, open **Settings → Secrets and variables → Actions**.
3. Add `TAURI_SIGNING_PRIVATE_KEY` with the complete private-key file contents.
4. If the key was generated with a password, add
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` as a repository secret.
5. Keep an offline backup of the private key. Losing it means future releases
   cannot update existing installations.

Do not commit `.tauri/` or paste the private key into logs, issues or chat.

## Windows Authenticode

Set these repository secrets when a code-signing certificate is available:

- `WINDOWS_CERTIFICATE`: Base64 of the PFX file
- `WINDOWS_CERTIFICATE_PASSWORD`: PFX password

The release workflow imports the PFX into the runner's current-user certificate
store and passes its thumbprint through a temporary Tauri config overlay.

## macOS signing and notarization

Set:

- `APPLE_CERTIFICATE`
- `APPLE_CERTIFICATE_PASSWORD`
- `APPLE_SIGNING_IDENTITY`
- `APPLE_ID`
- `APPLE_PASSWORD`
- `APPLE_TEAM_ID`

Without these secrets the workflow still builds unsigned artifacts, but macOS
Gatekeeper and Windows SmartScreen may warn users.
