# Security

Duskvault is free software with no warranty, written with AI. Please read the notice in the README before you trust it with important files.

## Reporting a problem

If you find a security problem, for example a way to read someone's keys or backups, please report it privately through the **Security** tab of this repository, using **Report a vulnerability**. Please do not open a public issue for it. Include the steps to repeat it and the version.

## How secrets are handled

Storage keys, Google Client secrets and sign-in tokens are kept only in Windows Credential Manager. They are not written to files and are not in the code. Optional encryption uses AES-256-GCM with a key made from your passphrase using Argon2id. If you lose the passphrase, the encrypted backups cannot be recovered.

## Supported versions

Only the latest release.
