# Contributing

Duskvault is free software under the GPL 3.0 or later, written with AI, and it comes with no warranty. Reviews, bug reports and suggestions are very welcome. They make it better for everybody.

## Reporting a bug or an idea

Open an issue on GitHub and use the template. Include the exact message Duskvault shows and the storage you use. Never paste keys, secrets or tokens, and blank them out in screenshots.

## Reviewing the code

The code is small enough to read in an afternoon. Good places to start:

- `src-tauri/src/engine.rs`: push, pull, versions and restore.
- `src-tauri/src/store.rs`: the storage layer (Backblaze B2, Google Drive, a folder).
- `src-tauri/src/gdrive.rs`: Google sign-in and Drive uploads.
- `src-tauri/src/crypt.rs`: optional encryption.

## Sending a change

1. Fork the repository and make a branch.
2. Keep the change small and say in the pull request what it does and why.
3. Run `npx tsc --noEmit` and `cargo test --lib` in `src-tauri`. They need no account or network.
4. Do not commit keys, secrets, tokens, real bucket names or personal paths. The real-storage tests read their settings from environment variables on purpose, see the README.

By sending a change you agree that it is released under the same licence as the rest of the project.
