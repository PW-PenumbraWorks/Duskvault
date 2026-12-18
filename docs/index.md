---
title: Duskvault tutorial
---

# Duskvault tutorial

<div class="notice" markdown="1">

**Read this first**

Duskvault is free, open-source software, and it was written entirely with AI. It comes with no warranty of any kind. We are not liable for security problems, or for lost, corrupted or deleted files, or for any financial loss or lost revenue that follows. Always keep your own separate backup of anything important, and test with a small folder before trusting it with real projects.

The source code is open (GPL-3.0). You can read it, have someone you trust review it, or adapt it to your own workflow. We welcome reviews, bug reports and suggestions through GitHub issues, so the tool gets better for everybody.

</div>

Duskvault is a free Windows app that backs up whole 3D project folders to storage you own, keeps a few versions of every file, and lets a second person pull your work. This page takes you from install to your first restore in about 15 minutes.

## Contents

1. [Install](#1-install)
2. [Make a bucket](#2-make-a-bucket)
3. [Connect Duskvault](#3-connect-duskvault)
4. [Add a project folder](#4-add-a-project-folder)
5. [Read the file list](#5-read-the-file-list)
6. [Push](#6-push)
7. [Pull](#7-pull)
8. [Compare, history and restore](#8-compare-history-and-restore)
9. [Space and cost](#9-space-and-cost)
10. [Working with someone else](#10-working-with-someone-else)
11. [More features](#11-more-features)
12. [Moving to a new PC](#12-moving-to-a-new-pc)

## 1. Install

Download the installer (the `.exe` file) from the [latest release on GitHub](https://github.com/PW-PenumbraWorks/Duskvault/releases/latest) and run it. Windows may say the publisher is unknown, because the installer is not code signed: choose **More info**, then **Run anyway**.

Duskvault opens in sample mode with three made-up projects, so you can click around before connecting anything.

## 2. Choose where backups go

Duskvault backs up to a place you own. You pay that company directly; Duskvault never sees your bill or your files. Three are supported:

| Service | About per TB a month | Good to know |
|---|---|---|
| [Backblaze B2](setup/#backblaze-b2) | $6.95 | Cheapest to store. First 10 GB free. Share links work. |
| [Google Drive](setup/#google-drive) | from $0 | 15 GB free, then a Google One plan (2 TB is about $10 a month). No share links. |
| [A folder](setup/#a-folder) | your hardware | A second drive or a network share. No account needed. No share links. |

Prices change; check the service's own page.

Step by step for each one, including every click in Backblaze and Google, is on the **[Set up storage](setup/)** page. Do that first, then come back here.

## 3. Connect Duskvault

Open **App settings** at the bottom left and go to **Where backups go**.

![Where backups go](img/08_settings.png)

1. Choose your service under **Storage**.
2. (Details in [Set up storage](setup/).) **Backblaze B2:** paste the **Key ID** and **Secret key**, then type the **Bucket** name and the **Endpoint**. **Google Drive:** paste the **Client ID** and **Client secret**, then press **Sign in with Google** and allow access in the browser. **A folder:** press Browse and pick it. Secrets are saved only in Windows Credential Manager, never in a file.
3. Type **Your name**. It is what the other person sees next to your pushes.
4. Press **Test connection**. It tells you if it works and whether it can write.

## 4. Add a project folder

Press **Add project folder** in the sidebar and pick the folder that holds the project, such as `D:\Projects\Ronin Bust`.

- Give it a name. Duskvault makes a short id from it; that id is the project's folder in the bucket.
- Choose a **folder layout** if the folder is new: Character, Environment kit, Texturing only, or the same folders as another project.
- Choose how many **versions to keep** per file. Two or three is plenty for most work.

Duskvault looks at every file in the folder and works out what to push. Big projects take a moment; the window stays usable.

You can also right-click a folder in Windows Explorer and choose **Back up with Duskvault**, once you turn that on in App settings.

## 5. Read the file list

![A project](img/01_project.png)

Each file has a status:

| Status | Meaning | What to do |
|---|---|---|
| Only on this PC | Never backed up | Push |
| Changed on this PC | Yours is newer than the cloud | Push |
| Newer in cloud | Someone pushed a newer one | Pull |
| Only in cloud | Not on this PC yet | Pull, or leave it in the cloud |
| Changed on both | Both copies changed since you last synced | Compare first, then pick one |
| Deleted on this PC | You deleted it here | Push to delete it in the cloud too, or pull it back |
| Up to date | Nothing to do | |

The tabs at the top filter the list: **Changes**, **To push**, **To pull**, **Changed on both** and **All tracked**. The dots under **Backups** show how many versions the cloud keeps.

## 6. Push

Tick the files you want, or press **Smart pick** for one-click choices such as *Everything to push*, *Changed today* or *Work files only*. Then press **Push**.

![Push](img/02_push.png)

- Add a short note so the other person knows what changed.
- Duskvault warns you before pushing a file someone else locked, a file that also changed in the cloud, or a very large file.
- Big files upload in parts. If the connection drops or you close the app, the next push carries on where it stopped.
- Files that shrink well are compressed first; images and video are not, since they are already compressed. Identical files are stored once.

Leave **Push automatically** in Project settings on a schedule if you'd rather not think about it.

## 7. Pull

Tick the files that are **Newer in cloud** or **Only in cloud** and press **Pull**. The download goes to a temporary file first and replaces yours only once it is complete and checked.

Pulling over a file you changed replaces your changes. Duskvault warns you first; push yours or compare before you say yes.

## 8. Compare, history and restore

Right-click any file for its menu.

![Right-click menu](img/07_menu.png)

**Compare** shows the cloud version next to yours. Meshes (FBX, OBJ, GLB) turn in 3D side by side with their UVs; textures show side by side with a slider.

![Compare](img/03_compare.png)

**History** lists every kept version with who pushed it, when, and the note.

![History](img/04_history.png)

- **Restore** puts that version on this PC. Your current file goes to the Recycle Bin, so nothing is lost. Push afterwards if the restored one should be the newest.
- **Pin as milestone** keeps a version forever, even when newer pushes would push it out.

**Check backups** in Project settings downloads nothing; it asks the cloud for every version and confirms they are all there.

## 9. Space and cost

Open **Cloud storage** at the bottom of the sidebar.

![Storage](img/05_storage.png)

- The map shows where the space goes: bigger square, more space. Click a folder to go inside, right-click a square to remove it.
- **Autosaves and backups** finds ZBrush QuickSaves, Substance autosaves, `.blend1` files and the like. **Clean up** removes them by rules you can change.
- **Keep in the cloud only** frees space on your PC and keeps the file in the cloud.
- Set a monthly **budget** in App settings and Duskvault warns you before you go over.

## 10. Working with someone else

Give the other person the same bucket details and their own key. On their PC they press **Add project folder**, pick your project from the list of projects already in the cloud, and choose an empty folder for it. Then they pull what they need.

![Activity](img/06_activity.png)

- **Activity** shows who pushed, pulled or deleted what, and when.
- **Lock for editing** tells the others you are working on a file. They see who locked it, and Duskvault warns them before they push it.
- **Copy share link** gives a private download link for one file, for a client, that stops working after the time you choose.
- A **read-only key** can pull but never push or delete. Good for a laptop or a freelancer.

## 11. More features

- **Encryption.** In Project settings, set a passphrase of at least 8 characters. Files are encrypted on your PC before upload, so the storage company only sees scrambled data. Write the passphrase down: without it the files cannot be restored, by you or by us. Encryption cannot be turned off for a project, and share links do not work for encrypted files.
- **Export as a zip.** Right-click files or a selection to save them as one zip for a client or a store.
- **Ignore list.** App settings has a list of folders and files Duskvault never looks at, such as caches.
- **Speed limits** for uploads and downloads, so a big push doesn't eat your connection.
- **Tray.** Keep Duskvault running in the tray and starting with Windows, with a reminder when files go too long without a backup.
- **Updates.** Duskvault checks once a day and shows a notice when a new version is out. It never installs anything by itself.

## 12. Moving to a new PC

Install Duskvault and connect the same bucket in App settings. Press **Add project folder**, pick the project from the list of projects already in the cloud, and choose an empty folder for it. Everything shows as **Only in cloud**; select all and pull. For an encrypted project, type the passphrase in Project settings first.

## Made with AI, no warranty

Duskvault was written entirely with AI coding tools (Anthropic's Claude), and it may contain mistakes.

It is free software under the [GNU General Public License, version 3 or later](https://github.com/PW-PenumbraWorks/Duskvault/blob/main/LICENSE), provided **as is, without any warranty**, as set out in sections 15 and 16 of that licence. To the extent the law allows, Penumbra Works and the contributors are not liable for lost data, unexpected storage bills or any other damage from using it. Nothing here limits rights you have by law that cannot be excluded.

Good habits: keep a second backup of anything you cannot lose, try a restore before you rely on Duskvault, and set a spending alert at your storage company.

Source code and bug reports: [github.com/PW-PenumbraWorks/Duskvault](https://github.com/PW-PenumbraWorks/Duskvault).
