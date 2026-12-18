---
title: Set up storage
permalink: /setup/
---

# Set up storage

<div class="notice" markdown="1">

**Read this first**

Duskvault is free, open-source software, and it was written entirely with AI. It comes with no warranty of any kind. We are not liable for security problems, or for lost, corrupted or deleted files, or for any financial loss or lost revenue that follows. Always keep your own separate backup of anything important, and test with a small folder before trusting it with real projects.

The source code is open (GPL-3.0). You can read it, have someone you trust review it, or adapt it to your own workflow. We welcome reviews, bug reports and suggestions through GitHub issues, so the tool gets better for everybody.

</div>

Duskvault backs up to a place you own. Pick one, follow its steps, then connect it in **App settings, Where backups go**. Each section ends with what to type in Duskvault.

[Back to the tutorial](../) · [Backblaze B2](#backblaze-b2) · [Google Drive](#google-drive) · [A folder](#a-folder) · [Common errors](#common-errors)

| | Cost | Share links | Best for |
|---|---|---|---|
| [Backblaze B2](#backblaze-b2) | about $7 per TB a month, first 10 GB free | Yes | Big projects, the cheapest per TB |
| [Google Drive](#google-drive) | 15 GB free, then Google One (2 TB is about $10 a month) | No | You already pay for Google storage |
| [A folder](#a-folder) | your own hardware | No | A second drive or a NAS on your network |

Prices change, check the company's own page. Duskvault never sees your bill, and it keeps your secrets only in Windows Credential Manager, never in a file.

## Backblaze B2

About 10 minutes. You need an email address and, after the free 10 GB, a card.

### 1. Make the bucket

1. Make an account at backblaze.com, open **Buckets** and press **Create a Bucket**.
2. Give it a name nobody else has, such as `penumbra-backups-7f3k`. Lowercase letters, numbers and dashes.
3. Set files to **Private**. Leave **Object Lock** off.
4. Turn on **Default Encryption** if you like. It is free.
5. Press **Create a Bucket**.

### 2. Keep only the last version

Duskvault keeps its own versions, so B2's would only cost you twice.

1. On your bucket, open **Lifecycle Settings**.
2. Choose **Keep only the last version of the file**, then **Update Bucket**.

### 3. Find the endpoint

On the bucket's page, copy the **Endpoint**, such as `s3.us-west-004.backblazeb2.com`. It is not the same for every bucket, so copy yours.

### 4. Make a key for this bucket only

1. Open **Application Keys** and press **Add a New Application Key**.
2. Name it, for example `Duskvault Francesco`.
3. Under **Allow access to Bucket(s)**, choose your bucket, not "All".
4. Set **Type of Access** to **Read and Write**.
5. Press **Create New Key**, then copy the **keyID** and the **applicationKey** now. B2 shows the applicationKey only once.

For a person who should only pull (a freelancer, a second PC), make a second key with **Read Only**.

### 5. Connect Duskvault

1. **App settings, Storage: Backblaze B2.**
2. Paste the **Key ID** and **Secret key**.
3. Type the **Bucket** name and paste the **Endpoint**.
4. Type **Your name**, then press **Test connection**, then **Save**.

You should see "Connected. Read and write both work."

## Google Drive

About 15 minutes, once. You make a free Google "app" so that Google knows who is asking to reach your Drive. It costs nothing and needs no billing account.

Duskvault only asks for the `drive.file` permission, so it can see just the files it made itself, in a folder called **Duskvault** in My Drive. It can never see the rest of your Drive.

### 1. Make a project

1. Go to [console.cloud.google.com](https://console.cloud.google.com) and sign in with the Google account whose Drive you want to use.
2. Open the project picker at the top and press **New project**. Name it `Duskvault`, then **Create**, and make sure it is selected.

### 2. Switch on the Drive API

1. Open **APIs & Services**, then **Library**.
2. Search for **Google Drive API**, open it and press **Enable**.

### 3. Set up the consent screen

1. Open **Google Auth Platform** and press **Get started**.
2. **App name:** Duskvault. **User support email:** your email. Press **Next**.
3. **Audience:** **External**. Press **Next**.
4. **Contact information:** your email. Press **Next**, accept the policy and press **Create**.

### 4. Add the permission

1. In Google Auth Platform, open **Data Access** and press **Add or remove scopes**.
2. Tick `.../auth/drive.file`, described as "See, edit, create and delete only the specific Google Drive files you use with this app". Press **Update**, then **Save**.

### 5. Publish the app

This avoids being signed out every week.

1. Open **Audience** and press **Publish app**, then **Confirm**.

Google needs no review for `drive.file`. While the app is in **Testing**, only listed test users can sign in and Google ends the sign-in every 7 days. If you would rather stay in Testing, add your own address under **Test users** instead.

### 6. Make the client

1. Open **Clients** and press **Create client**.
2. **Application type: Desktop app.** Name it `Duskvault`, then **Create**.
3. Copy the **Client ID** and the **Client secret**.

If Google asks "What data will you be accessing?" in the older **Credentials** wizard, choose **User data**, not "Application data". Application data makes a service account, which has its own empty Drive and cannot reach yours.

### 7. Connect Duskvault

1. **App settings, Storage: Google Drive.**
2. Paste the **Client ID** and **Client secret**.
3. Press **Sign in with Google**. Your browser opens. Pick your account and press **Allow**.
4. If Google says it has not verified the app, press **Advanced**, then **Go to Duskvault**. It is your own app, so that is safe.
5. Back in Duskvault it says "Signed in as ...". Press **Test connection**, then **Save**.

Your backups appear in My Drive, in the **Duskvault** folder, as files with long names such as `projects/ronin-bust/files/...`. Leave them there. Moving or renaming them in Drive breaks the backup.

Google Drive cannot make private links that expire, so **Copy share link** is not available here.

## A folder

Nothing to set up. Use it for a second drive, a USB disk, a NAS or any network share you can open in Windows.

1. **App settings, Storage: A folder or network drive.**
2. Press **Browse** and pick an empty folder, such as `E:\DuskvaultBackups` or `\\nas\backups\duskvault`.
3. Press **Test connection**, then **Save**.

Keep the drive or share connected while you push or pull. Duskvault tells you if it cannot reach the folder. Share links and the cost estimate do not apply here.

## Common errors

| What you see | What it means | What to do |
|---|---|---|
| **Access blocked: Duskvault has not completed the Google verification process** (Error 403: access_denied) | The Google app is in Testing and your account is not a test user. | In Google Auth Platform, **Audience**, press **Publish app**, or add your address under **Test users**. Then sign in again. |
| **Your Google sign-in ended. Sign in again in Settings.** | The sign-in expired, usually after 7 days in Testing, or you removed access in your Google account. | Press **Sign in with Google** again. Publish the app to stop it repeating. |
| **Google doesn't know this Client ID and secret** | One of the two was copied wrongly. | Copy both again from **Clients** in the Google console. No spaces at the ends. |
| **The Google Drive API is not switched on** | Step 2 was skipped, or done in a different project. | In **APIs & Services, Library**, enable **Google Drive API** in the Duskvault project. Wait a minute. |
| **redirect_uri_mismatch** | The client was made as a Web application. | Make a new client with type **Desktop app**. |
| **Google did not give a long-lived sign-in** | Google had already given Duskvault access once. | Open myaccount.google.com/permissions, remove Duskvault, and sign in again. |
| **Your Google Drive is full** | The account has no space left. | Free space in Drive, or buy a Google One plan. |
| **B2 refused the key** | Wrong key ID or key, or the key cannot reach this bucket. | Make a new key (B2 step 4) limited to this bucket, with Read and Write. |
| **That bucket was not found** | The bucket name or endpoint is wrong. | Copy the bucket name and the endpoint from the B2 bucket page. |
| **Could not reach the endpoint** | No connection, or a typo in the endpoint. | Check your internet and the endpoint. It starts with `s3.` and has no `https://` needed. |
| **This key can only read** | The key is Read Only. | That is fine for pulling. For pushing, make a Read and Write key. |
| **The backup folder can't be reached** | The drive or network share is not connected. | Connect it and open it once in Explorer, then try again. |
| **Stopped at 40%... Push again to carry on** | The connection dropped during a big upload. | Push again. It carries on from where it stopped, as long as the file has not changed. |
| **Windows protected your PC** (SmartScreen) | The installer is not code signed. | Press **More info**, then **Run anyway**. |

Still stuck? Open an issue at [github.com/PW-PenumbraWorks/Duskvault](https://github.com/PW-PenumbraWorks/Duskvault/issues) with the exact message. Never paste your secret key, Client secret or applicationKey.

Duskvault was made with heavy help from AI and comes with no warranty. See [the tutorial](../#made-with-ai-no-warranty).
