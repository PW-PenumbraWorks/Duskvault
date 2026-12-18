# Duskvault

> [!WARNING]
> **Read this first**
>
> Duskvault is free, open-source software, and it was written entirely with AI. It comes with no warranty of any kind. We are not liable for security problems, or for lost, corrupted or deleted files, or for any financial loss or lost revenue that follows. Always keep your own separate backup of anything important, and test with a small folder before trusting it with real projects.
>
> The source code is open (GPL-3.0). You can read it, have someone you trust review it, or adapt it to your own workflow. We welcome reviews, bug reports and suggestions through GitHub issues, so the tool gets better for everybody.

Push and pull whole 3D project folders to storage you own. Duskvault keeps a few versions of every file, shows what changed on your PC and what is newer in the cloud, and lets you compare, restore and clean up, without the weight of git or Perforce.

Made by [Penumbra Works](https://penumbraworks.com) for our own ZBrush, Substance and Blender projects, where single files are often several gigabytes. Free and open source.

![Duskvault in its six themes](branding/theme-shots/all-themes-split.png)

**[Read the tutorial](https://pw-penumbraworks.github.io/Duskvault/)** for pushing, pulling and restoring, and **[Set up storage](https://pw-penumbraworks.github.io/Duskvault/setup/)** for Backblaze B2, Google Drive and folders, with the common errors.

## What it does

- **Whole files, per file.** Each push uploads only the files you pick. No branches, no merges, no repository to break.
- **Your own storage.** Backblaze B2, Google Drive, or a plain folder (a second drive or a network share). You pay the storage company directly, usually cents a month per project.
- **Versions you control.** Keep 1 to 20 versions per file, pin milestones so they are never removed, restore any older one.
- **Compare before you pull.** Meshes and textures side by side, the cloud version next to yours.
- **Big files done right.** Uploads in parts that carry on after a lost connection, speed limits, compression for files that shrink, and one stored copy for identical files.
- **Space.** A storage map, the monthly cost, a budget warning, Clean up rules for autosaves, and files you can keep in the cloud only.
- **Small teams.** Activity feed, file locks, share links and read-only keys.
- **Optional encryption** on your PC before upload, with a passphrase only you know.
- Zip export for clients, folder templates, an Explorer right-click entry, tray mode and scheduled pushes.

Windows 10 and 11, 64-bit.

## Download

<!-- DOWNLOAD: the one place that says where the installer comes from -->
Duskvault is free. Get the Windows installer from the [latest release](https://github.com/PW-PenumbraWorks/Duskvault/releases/latest) here on GitHub. You can also build it yourself, see [Building](#building).
<!-- /DOWNLOAD -->

Windows may warn about an unknown publisher the first time, because the installer is not code signed. Choose More info, then Run anyway.

## Made with AI, no warranty

Duskvault was written entirely with AI coding tools (Anthropic's Claude), and it may contain mistakes.

It is provided **as is, without any warranty**, as set out in sections 15 and 16 of the GNU GPL. To the extent the law allows, Penumbra Works and the contributors are not liable for lost data, unexpected storage bills or any other damage from using it. Keep a separate backup of work you cannot lose, test a restore before you rely on it, and set a spending alert with your storage company.

Nothing here limits rights you have by law that cannot be excluded.

## Building

You need [Rust](https://rustup.rs), [Node.js](https://nodejs.org) 20 or newer and the [Tauri prerequisites for Windows](https://v2.tauri.app/start/prerequisites/).

```
npm install
npm run tauri dev       # run it
npm run tauri build     # make the installer in src-tauri/target/release/bundle
```

Tests: `cd src-tauri && cargo test --lib`. The test against real storage is skipped unless you set `DV_E2E_S3="endpoint|bucket|keyId"` (Backblaze B2) or `DV_E2E_GDRIVE="<Client ID>"` (Google Drive, signed in through the app first) and run it with `-- --ignored`. It makes a project named `duskvault-test-*` and deletes it afterwards.

Your secret key is kept only in Windows Credential Manager, never in a file.

## Contributing and security

Bug reports, suggestions and code reviews are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem privately, see [SECURITY.md](SECURITY.md).

## Licence

Duskvault is free software by Penumbra Works, released under the GNU General Public License, version 3 or (at your option) any later version. See [LICENSE](LICENSE). You can use, study, change and share it, and anyone who shares a changed version must share its source under the same licence.

The Penumbra Works name and eclipse logo are not covered by the licence. If you publish a changed version, please give it your own name and logo.
