# EasySync

<p>
  <a href="https://github.com/jiaoyingxing/easy-sync/releases"><img alt="Release downloads" src="https://img.shields.io/github/downloads/jiaoyingxing/easy-sync/total.svg?style=flat-square&label=Release%20downloads&logo=github" height="24" /></a>
  <a href="https://github.com/jiaoyingxing/easy-sync/releases"><img alt="Last release" src="https://img.shields.io/github/release-date/jiaoyingxing/easy-sync?style=flat-square&label=Last%20release&logo=github" height="24" /></a>
  <a href="https://community.obsidian.md/plugins/easy-sync"><img alt="Obsidian Community Plugin" src="https://img.shields.io/badge/Obsidian-Community%20Plugin-7C3AED?style=flat-square&logo=obsidian&logoColor=white" height="24" /></a>
  <img alt="Obsidian version requirement" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fjiaoyingxing%2Feasy-sync%2Fmain%2Fmanifest.json&query=%24.minAppVersion&label=Obsidian&suffix=%2B&color=7C3AED&logo=obsidian&logoColor=white&style=flat-square" height="24" />
  <a href="./LICENSE"><img alt="License" src="https://img.shields.io/github/license/jiaoyingxing/easy-sync?style=flat-square" height="24" /></a>
  <a href="./README.md#易同步easysync"><img alt="CN 中文版" src="https://img.shields.io/badge/CN-%E4%B8%AD%E6%96%87%E7%89%88-d32f2f?style=flat-square" height="24" /></a>
</p>

EasySync keeps your Obsidian vault in sync across your computer, phone, and tablet.

No server, no complex setup — sign in to OneDrive and sync.

Two-way and one-way sync modes are both supported.

## Table of contents

- [1. Installation and usage](#1-installation-and-usage)
- [2. Data and privacy](#2-data-and-privacy)
- [3. Configuration and sync scope](#3-configuration-and-sync-scope)
- [4. How conflicts are handled](#4-how-conflicts-are-handled)
- [5. Migrating from other sync methods](#5-migrating-from-other-sync-methods)
- [6. Usage notes](#6-usage-notes)
- [7. FAQ](#7-faq)
- [8. License and support](#8-license-and-support)

## 1. Installation and usage

> [!WARNING]
> **Read this first**
> 1. **Don't mix it with other sync methods.** Don't put your vault inside a cloud-synced folder such as iCloud or the OneDrive client, and don't let other sync tools such as Obsidian Sync or Remotely Save manage the same vault. When two sync programs change the same files, they conflict with each other — files can even end up deleted, re-uploaded, and deleted again in a loop. Keep your vault in a plain local folder and let EasySync be the only tool managing it.
> 2. **Set up every device separately.** Setting it up on one device doesn't make sync work everywhere: on each device you need to install EasySync, sign in to the same OneDrive account, configure its own settings, and run the sync.
> 3. **You don't need the OneDrive app.** The plugin connects to your OneDrive account directly — installing EasySync and signing in is all it takes; it doesn't rely on the OneDrive client.
> 4. **Use the same vault name on every device.** Vaults with different names are treated as two unrelated vaults and never sync with each other. For renaming a vault and using multiple vaults, see [section 1.5](#15-multiple-vaults-renaming-and-joining-an-existing-cloud-repository).
> 5. **Run the first sync on the device with the most complete content. Review the sync plan the plugin shows and confirm it, then wait for this first device to show “Sync complete” or “Synced” before setting up sync on your other devices.** The first sync builds the baseline and is slower than everyday syncs — that's normal.

### 1.1 Install the plugin

In Obsidian, open:

**Settings → Community plugins → Browse → Search for EasySync → Install and enable**

EasySync requires Obsidian `1.11.4` or later.

For manual installation, download `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/jiaoyingxing/easy-sync/releases) and place them in:

```text
<your-vault>/.obsidian/plugins/easy-sync/
```

Then enable EasySync in Obsidian.

### 1.2 Prepare your vault

Keep an independent backup of important vaults before you start. Where the vault should live and how to name it on each device: see items 1 and 4 of [**Read this first**](#1-installation-and-usage) at the top.

### 1.3 Sign in to OneDrive

Open:

**Obsidian Settings → EasySync → OneDrive account → Log in**

Sign-in opens your system browser for Microsoft authorization; on mobile, return to Obsidian when prompted after authorization. If this device cannot complete the redirect, use **Enter a code** instead.

### 1.4 Run the first sync

Start on the device with the most complete copy and select **Sync now**: EasySync shows the sync plan first, and nothing is uploaded, overwritten, moved, or deleted until you confirm it. To exclude some folders or large files first, use **Adjust scope** on the plan page. Confirm the plan, wait for this round to finish, and then sync your other devices.

If this vault previously synced with Remotely Save and remote encryption is off, the first sync may ask whether to adopt the old repository automatically — no re-upload needed (conditions and limits in [5.2](#52-from-remotely-save)).

If a new device has no content yet:

1. Create an empty vault with the same name.
2. Install EasySync and sign in.
3. Select **Sync now**.
4. Wait for the cloud files to finish downloading.

If the cloud already has an active EasySync repository with the same name, the new device connects to it directly and shows the first-sync plan. If the cloud has active repositories under different names (including names that differ only in letter case), a join choice screen appears — see [section 1.5](#15-multiple-vaults-renaming-and-joining-an-existing-cloud-repository). When upgrading from an older version, the first sync may first ask you to confirm switching to the new sync method; update EasySync on your other devices first, then follow the prompt.

The first sync scans every file, computes fingerprints, and establishes a shared baseline, so it takes noticeably longer than later syncs on large vaults or slow networks. After that, syncs mainly check incremental changes, large files use chunked uploads, and mobile downloads are verified before replacing local files.

### 1.5 Multiple vaults, renaming, and joining an existing cloud repository

These rules apply to OneDrive; WebDAV is experimental and does not follow repository renames.

**Multiple vaults**

One OneDrive account can sync multiple vaults, each with a different name. Install and enable EasySync separately in each vault, and sign in and sync for each one. Repository names are unique within an account, and names that differ only in letter case count as duplicates; the same vault must use the exact same name on every device (spaces, punctuation, and full-width versus half-width characters all count as different characters). Devices using the same name sync the same cloud repository; to create an independent repository, choose a name that has never been used. Each repository keeps its own notes, sync records, and settings.

**Renaming a vault**

First update EasySync to the latest version on every device that syncs this vault, and wait for any sync in progress to finish. Start the rename on one device only: close this vault's window (or switch to another vault), rename the vault in Obsidian's vault manager, and reopen it. On desktop you can also quit Obsidian, rename the vault folder, and open it again. Then select **Sync now**.

After the rename succeeds, other devices show **Repository needs rename** the next time they sync (if auto sync is off, select **Sync now** once): follow the prompt to give the local vault the same new name, reopen it, and continue syncing. The old name is not released immediately: it stays reserved until every device that has synced this vault with the newer EasySync has confirmed the new name (including devices that have not been opened for a while), with no manual release or timeout. For a device you no longer use, sign out of EasySync or reset its sync state there first. Until then, no other repository can use the old name. Start a rename on one device only, don't rename several devices to different names at once, and don't use "create a new vault and copy the content" as a rename. Don't rename the cloud folder directly on the OneDrive website or in the OneDrive app; if it has already been renamed there, EasySync stops and asks you to **Restore original** or **Adopt new name**.

**Joining an existing cloud repository**

A same-name repository that another device already syncs with EasySync can be joined directly: create an empty vault on this device with exactly the same name as the cloud repository, install EasySync, sign in, and select **Sync now**. EasySync connects to that repository directly and reviews the first-sync plan before downloading and reconciling cloud content; nothing changes until you confirm.

A new device must join using the cloud repository's current name. An old name that the cloud still reserves cannot be used to join either: a first sync under the old name reports **Repository name unavailable** and does not show the join choice screen.

If the cloud only has active EasySync repositories with different names, the first sync shows a choice screen: rename this vault to one of the existing cloud names and sync again to join it, or confirm syncing the current name as a new repository. The choice screen lists only other active repositories; a reserved old name or other leftover directories are not included. If the current name differs from an existing cloud repository only in letter case, it cannot be used as a new repository: rename this vault to the cloud repository's actual name to join it, or choose a genuinely different name. New and old repositories never sync with each other. If the first sync fails or is cancelled partway because of a temporary problem such as a dropped connection or timeout, keep the vault name unchanged and retry as prompted; don't rename the vault, create another one, or reset sync state. **Repository name unavailable** is not a temporary failure of this kind — see [section 7.6](#76-what-if-the-first-sync-reports-repository-name-unavailable).

EasySync creates its own cloud repositories. It cannot see, and will not use, a regular folder you created yourself elsewhere in OneDrive. If you copy notes by hand into `Apps/EasySync/vaults/<vault-name>/files/` beforehand, the first sync reports **Repository name unavailable**. To migrate, keep your local content and an independent backup, and complete the first sync from this device as described in [section 5](#5-migrating-from-other-sync-methods); do not copy files into EasySync's cloud folder by hand first.

### 1.6 Everyday usage

After the first sync finishes, open the EasySync side panel from the ribbon or the command palette. It shows the current sync status, files waiting for a decision, and recent sync history; select **Sync now** there to run a manual sync at any time. Keep using each vault normally in Obsidian — EasySync detects local changes, and the enabled automatic sync channels can upload and download them without manual steps. If a device is offline, sync again once it is back online.

## 2. Data and privacy

### 2.1 Where your cloud files live

EasySync stores each vault separately inside its OneDrive app folder:

```text
Apps/EasySync/vaults/<vault-name>/files/<your-file-path>
```

For example:

```text
Apps/EasySync/vaults/My Notes/files/Projects/Plan.md
```

The `files` directory contains the vault files included in sync, and you can browse them from OneDrive on the web or in its apps. The location and structure of the cloud folder are fixed by EasySync and cannot be customized. The sibling `.easy-sync` directory stores sync state — do not manually edit, move, or delete anything inside it.

### 2.2 How data is transferred

Synced files stay in your own OneDrive account. EasySync connects directly to Microsoft sign-in and Microsoft Graph with no third-party relay, and its sync paths are limited to the app folder `Apps/EasySync/`. Every upload recomputes each file's content hash to confirm nothing changed in transit, and downloads are verified before overwriting local files.

When a computer on the same local network is signed in to the same account, is syncing the same vault, and has Obsidian open, files at or above the **Trigger file size** (8 MB by default) are taken straight from that computer during a phone download; if it cannot connect, the phone gets them from OneDrive instead. This is **LAN acceleration** (experimental, on by default): pairing information is exchanged through your own OneDrive folder, and file content travels directly between the two devices with no third-party server in between. To turn it off, go to Settings → Maintenance → Experimental.

The plugin checks for a new version through GitHub raw files (`raw.githubusercontent.com`) first, falling back to a public CDN (jsDelivr); it reads the latest version number only. When the sidebar shows an update prompt, it reads that version’s public release notes from GitHub Releases (`api.github.com`). Neither request uploads anything; if the check still fails, it silently retries after one hour.

The current Microsoft permissions are:

- `Files.ReadWrite.AppFolder`: read and write EasySync's OneDrive app folder;
- `Files.Read`: read and download files;
- `User.Read` and `offline_access`: identify the active account and maintain sign-in.

No telemetry, ads, or behavioral analytics; diagnostic logs stay in the local plugin directory, and a diagnostic report is written to the vault only when you explicitly generate one — it is redacted and contains no note content or account credentials. The source is published on GitHub for review.

### 2.3 Recovering files and backups

When EasySync deletes a cloud file or folder on your behalf, it records a recovery clue. Deleted files and folders can be brought back from the plugin's **Sync recycle bin** (Settings → Maintenance → Advanced): records are kept for about 30 days, and restoring asks OneDrive to put the file back at its original location, returning to your devices on the next sync.

In the file context menu, **Recover previous versions** shows the history OneDrive keeps, earlier local versions kept on the device (up to 8, for 30 days), and local versions discarded during conflicts. Restoring only creates a copy and never overwrites existing files (see [section 4](#4-how-conflicts-are-handled)).

Recovery and the Recycle Bin still do not replace an independent backup — keep important content backed up regularly, in a place no sync tool manages.

## 3. Configuration and sync scope

- Normal files and folders in the vault — notes, images, audio, PDFs, attachments — sync in both directions by default, with no extra configuration;
- Everything else in Obsidian is not synced unless you enable it under **Sync scope** in settings.

Other options can be enabled as needed:

| Setting | Where | Notes |
| --- | --- | --- |
| Sync mode | Sign in | Two-way by default; can be set to one-way sync — see [3.3](#33-sync-modes-two-way-and-one-way) |
| Community plugins | Community plugin sync | Plugin files can be selected individually; each plugin's `data.json` is controlled separately by **Community plugin data** |
| Community plugin data | Community plugin sync | Each plugin's `data.json` can be selected separately; devices with this on share one copy, so a change on any device replaces the settings on the others — leave out plugins that need per-device settings |
| Folders not synced, Large files not synced | Sync scope | Apply only to the current device; excluded folders and files over the size limit are not synced, are never deleted from the device or the cloud, and are marked ⊘ in Obsidian's file list |
| Content | Sync scope | EasySync self-sync (on by default), editor settings, appearance, themes and snippets, hotkeys, bookmarks, and core plugins can be controlled separately |
| Auto sync | Auto sync | Under the master switch, three channels — **Sync on startup**, **Scheduled sync**, and **Sync after changes** — are configured separately; **Sync now** remains available when auto sync is off |
| Automatic handling | Auto sync | Merging non-overlapping text edits is on by default; applying remote deletions locally is off by default, and uncertain cases become conflicts or pending decisions |
| Status icon | Display | On by default; shows a persistent sync status icon in the bottom corner; click it to sync now or view details. The meaning of each icon is listed under **Icon meanings** on the same page |
| Notification banners | Display | All by default; can be set to "Important only" or "Off"; critical alerts such as sign-in expiration are always shown |
| LAN acceleration | Maintenance → Experimental | On by default; a phone on the same local network can take files straight from the computer — see [2.2](#22-how-data-is-transferred) |
| Diagnostic logging | Maintenance | Off by default; enable it when investigating a problem and generating a diagnostic report |

Settings are stored in the plugin data for each repository and device (for example, folders not synced and notification banner levels); they do not automatically change other devices or other repositories.

### 3.1 Obsidian configuration included (whitelist)

When the corresponding option is enabled, these objects under `.obsidian` are synced:

- Editor settings (`app.json`)
- Appearance settings (`appearance.json`)
- Themes (`themes/`) and snippets (`snippets/`)
- Hotkeys (`hotkeys.json`)
- Core plugin enable states (`core-plugins.json`)
- Bookmarks (`bookmarks.json`)
- Community plugins: the three plugin files (`main.js`, `manifest.json`, `styles.css`) of plugins participating in sync on this device; plugin data (`data.json`) requires a separate opt-in under **Community plugin data**, and devices with it on share one copy of those settings
- EasySync itself: the plugin files propagate to other devices, controlled by the **EasySync self-sync** switch on the **Sync scope** page (on by default)

Community plugin **enable state is not part of the sync scope**: each device can enable or disable plugins independently.

Community plugins don't delete across devices either: uninstalling affects only that device, and a deleted cloud copy comes back as long as some other device still syncs the plugin. To delete one everywhere: uninstall it on every device, then use the delete icon on its row in Settings → Community plugin sync → Manage community plugins to clear the cloud copy.

Note: even with automatic merging of non-overlapping text edits enabled, files under `.obsidian` are never merged automatically — conflicts there always require you to choose the local or the remote side.

### 3.2 What is not synced

- Everything under `.obsidian` outside the whitelist — configs, caches, and session files that plugins generate inside their own plugin folders, plus other files at the root of the config directory — stays on the device where it was created;
- Hidden dot-folders (such as `.git` and `.trash`) do not participate in normal sync; `.trash/`, `.DS_Store`, and `Thumbs.db` are excluded by default;
- EasySync's own state, caches, logs, and recovery copies never sync;
- **Folders not synced** remove an already-synced folder from this device only: nothing is deleted locally or in the cloud, and other devices are unaffected.

> Keep content you want to share across devices in a normal visible folder.

### 3.3 Sync modes: two-way and one-way

Two-way sync is the default: changes on this device and in the cloud sync to each other. Under **Sync mode** in settings you can switch to one-way sync:

- This device no longer uploads notes or attachments to the cloud automatically; files changed or deleted in the cloud are updated or deleted here too;
- New and edited files stay on this device: an edited file reverts to the cloud version and your changes are saved as a separate copy; a new file stays as it is. Both are listed in the sync panel, where you can upload them to the cloud or keep them on this device;
- This mode only applies to notes and attachments; plugins and other configuration keep syncing as usual.

It suits setups where one device maintains the content and the others only read from it. Switching requires manual confirmation; when you switch back to two-way sync, everything not yet uploaded from this device is synced to the cloud.

### 3.4 Freeing up local space and cloud-only files (OneDrive only)

On a device short on space, you can remove an attachment you are not using right now from the device while keeping the cloud copy, and download it back when needed.

- **Free up**: right-click an ordinary attachment in Obsidian's file list (on mobile, press and hold) and choose **Free up local space (keep in cloud)**. The local copy is deleted outright — it does not go to the recycle bin — while the cloud file and your other devices are unaffected. There is no minimum file size; Markdown (`.md`), Canvas (`.canvas`), Bases (`.base`), and dot-prefixed directories are not offered. When a file is not eligible the menu item is greyed out with the reason.
- **Download back**: right-click the row and choose **Download to this device**, or use **Download back to this device: all cloud-only files** from the command palette to fetch everything at once; files of 50 MB and above open the detail card first so you can check the size. Sync never downloads a released file on its own.
- **Delete**: choosing **Delete** on the row is what deletes the cloud copy (it goes to the OneDrive recycle bin); it cannot be restored from this device afterwards.

After a file is released, a **cloud-only** row stays in the file list: a blue cloud means released, a blue download arrow means downloading, and an orange crossed-out cloud means the file is no longer in the cloud. EasySync remembers that the file is missing locally because you released it, so it never treats that as a deletion or touches the cloud copy. Until you download it again, though, the cloud holds the only copy and notes that reference the file show it as missing — keep an independent backup of anything important.

## 4. How conflicts are handled

EasySync records the last successfully synced content of every file as a baseline and uses content hashes to compare what changed locally and remotely.

It can handle these automatically:

- Only one side changed;
- Both sides have identical content;
- Both sides edited the same text file in non-overlapping locations;
- A file or folder was only renamed or moved, its content is unchanged, and its identity can be confirmed;
- The remote file was deleted, the local file has not changed since the baseline, and you authorized the corresponding action.

These normally require your decision or another review:

- Both sides changed the same line or overlapping content;
- No trustworthy shared version is available;
- A binary file such as an image, PDF, or archive changed on both sides;
- An Obsidian-managed configuration file conflicts;
- A file was renamed or moved while its content also changed, the target is occupied, or the original identity cannot be determined uniquely;
- A file changed again after the sync plan was created, or the account, vault scope, or remote version has changed.

EasySync does not overwrite one side merely because a file "looks newer".

When both sides changed the same file's content, **Keep both** is available alongside **Keep local** and **Keep cloud**: the local version stays where it is, and the cloud version is saved next to it as a conflict copy, so both survive. When a file ends up at different paths on the two devices and its content differs too, the same three options apply.

When you choose the cloud version in a conflict, the local version being discarded is safely archived first; discarded content and deleted files can be recovered through the entrances in [section 2.3](#23-recovering-files-and-backups).

## 5. Migrating from other sync methods

If you already sync another way, follow the steps below. Remember three things while migrating: keep the original vault and an independent backup; do not let two sync tools manage the same local vault; and if the first sync plan shows an unexpected number of uploads, downloads, or conflicts, cancel it and re-check the vault name, directory structure, sync scope, and encryption settings before starting over.

### 5.1 From the OneDrive app

If the vault is in a OneDrive-synced folder: make sure OneDrive has finished syncing and every file is fully downloaded rather than a cloud-only placeholder; close Obsidian and pause OneDrive, copy the entire vault to a normal local folder outside OneDrive, and open that copy in Obsidian.

Install and enable EasySync, sign in to the OneDrive account that holds the old vault, and select **Sync now** to upload from this device. Confirm the first-sync plan and wait for the upload to finish; once the cloud content is complete and syncing works, deal with the old vault in the OneDrive folder.

### 5.2 From Remotely Save

**Automatic migration (recommended)**: after you sign in to OneDrive, EasySync checks the OneDrive app folder for a Remotely Save repository with the same vault name — if one is found, you get a brief notice, and in a vault that has never synced, the **first sync** opens a choice:

- **Migrate**: the old repository is adopted wholesale into EasySync's cloud folder — no re-upload needed. Files identical to the cloud are registered as-is without uploading; differing files are listed in the sync plan and only processed after your confirmation — once confirmed, those decisions cannot be undone (except via the OneDrive recycle bin). Disable Remotely Save on your other devices before migrating; EasySync will remind you again afterwards.
- **Direct sync**: ignore the old repository and start from the local content; you will not be asked again.
- Not ready to decide: just close the dialog — nothing syncs this round, and you will be asked again at the next first-sync attempt.

If OneDrive rejects the automatic migration (for example, EasySync's cloud folder already has content), your content is not changed at all: you can switch to a direct sync. If the migration failed for another reason, you can also retry later.

> Note: if remote encryption is enabled in Remotely Save, the cloud content is ciphertext and automatic migration does not apply — EasySync will not show the migration prompt for an encrypted repository. Use the manual steps below.

**Manual migration (fallback)**: finish one last sync, confirm that it succeeded, and disable Remotely Save on every device. If remote encryption is on, first restore the complete unencrypted vault locally with Remotely Save. Then select **Sync now** from this complete local vault and let EasySync perform the initial upload.

### 5.3 From iCloud on iOS

Do not turn off iCloud first. In the Files app, make sure `iCloud Drive/Obsidian/<your-vault-name>/` is fully downloaded, and use **Keep Downloaded** for items that remain cloud-only. Then create a local Obsidian vault with the same name and iCloud storage disabled, close Obsidian, and copy everything inside the old vault root into that new vault (located at `On My iPhone/Obsidian/<your-vault-name>/` or `On My iPad/Obsidian/<your-vault-name>/`).

Reopen Obsidian and verify that notes, attachments, and folders are complete before installing EasySync and running the first sync. iCloud and the OneDrive storage used by EasySync are separate clouds, so one initial upload is still required; keep the original iCloud vault until that upload and a second stable sync have completed before deciding whether to remove it.

## 6. Usage notes

EasySync is a cross-device file sync tool, not a real-time collaboration service; do not edit the same file on several devices at the same time either.

Two other points are not repeated here: do not mix EasySync with other sync tools (see item 1 of [**Read this first**](#1-installation-and-usage) at the top), and sync is not a substitute for an independent backup (see [section 2.3](#23-recovering-files-and-backups)).

## 7. FAQ

### 7.1 Can I sync multiple vaults?

Yes. How many you can use depends on your OneDrive storage. Under one account, each vault syncs separately when it has its own name; devices using the same vault name sync the same repository. For renaming a vault and reusing old names, see [section 1.5](#15-multiple-vaults-renaming-and-joining-an-existing-cloud-repository).

### 7.2 Is my data safe? Is there end-to-end encryption?

EasySync does not provide end-to-end encryption: the cloud copies are plain files stored in your own OneDrive, where you can view them at any time (see [section 2](#2-data-and-privacy)).

Data safety rests mainly on three points:

- Files stay in your own OneDrive account, with a direct connection to Microsoft and no third-party server;
- Sensitive operations such as deletion have confirmation and protection mechanisms; mistakenly deleted files can be recovered from the plugin's Sync recycle bin (kept for about 30 days), or from the OneDrive Recycle Bin according to your account policy;
- Sign-in protection and optional two-step verification on your OneDrive account protect these files too; enabling two-step verification is recommended.

If you need end-to-end encryption where even the cloud provider cannot read the content, EasySync does not offer it today.

### 7.3 Why no S3, Google Drive, or other backends?

EasySync is built primarily around OneDrive: incremental checking, chunked uploads, and change detection rely on mechanisms that OneDrive's official API provides — they cannot be added by swapping in a different server address.

WebDAV has experimental support only and is still in testing; it is less stable and less capable than OneDrive (for example, deletions do not go to a recycle bin and there is no version history), so it is not recommended as your everyday option.

If you are coming from another sync setup, [section 5](#5-migrating-from-other-sync-methods) covers migration paths from a OneDrive folder, Remotely Save, and iCloud.

### 7.4 Is EasySync free?

Yes. EasySync is open source under the [MIT License](LICENSE), and all features are free to use.

### 7.5 Why are uploads fast but downloads slow?

Different routes: uploads go straight into Microsoft's storage service, while downloads are fetched from Microsoft's file-delivery endpoint — the quality of that leg depends on your network, which the plugin cannot control. On weak cellular, during evening peaks, or on a poor carrier route, downloads can drop to tens of KB/s or fail intermittently; this is not a plugin fault. Interrupted downloads resume from their breakpoint and never restart from zero.

If a computer signed in to the same account and syncing the same vault is nearby, keep the phone and the computer on the same local network with Obsidian open on the computer: files at or above the trigger size are taken straight from the computer instead of over this route (see [2.2](#22-how-data-is-transferred)).

If downloads stay slow, try in order:

1. **Switch DNS**: on phones, in the Wi-Fi settings (iOS: "Configure DNS"; Android: "Private DNS"); on computers, in network settings or on the router. Suggested values: 223.5.5.5 (AliDNS) or 119.29.29.29 (DNSPod) in mainland China; 1.1.1.1 or 8.8.8.8 elsewhere — when the default resolver cannot reach the delivery endpoint, a public one often resolves.
2. **Check proxies and firewalls**: make sure their rules do not miss or block the Microsoft download domain `my.microsoftpersonalcontent.com`; on some networks, routing it through a proxy is actually faster.
3. **Switch networks or sync off-peak**: a different Wi-Fi or an off-peak hour often fixes it by itself.
4. **(Desktop) edit the hosts file**: point `my.microsoftpersonalcontent.com` to a reachable IP. Technical, may stop working when Microsoft changes its infrastructure, and a last resort.

If it stays slow, report as described in [section 8](#8-license-and-support) and include a diagnostic report — it helps tell a network issue from a plugin issue.

### 7.6 What if the first sync reports “Repository name unavailable”?

This means the name is already in use or reserved by a cloud repository (including an old name from before a rename); it is not a temporary network error. Keep your local content and an independent backup first, do not repeatedly reset sync state, and do not delete folders in OneDrive.

If your local content is complete and you just want to start syncing: rename this vault to a name that has never been used, then follow the first-sync flow. EasySync creates its own cloud repository and neither takes over nor automatically deletes the old cloud folder.

If your local content is incomplete, or you are sure no cloud repository is using the name: stop renaming or deleting anything, generate a diagnostic report and share it when you report the problem, so the cloud folder state can be checked before proceeding.

## 8. License and support

EasySync is open source under the [MIT License](LICENSE).

- Having trouble? Generate a **Diagnostic report** from EasySync settings and include the complete report when you file an issue at [GitHub Issues](https://github.com/jiaoyingxing/easy-sync/issues).
- Product discussion: search for **焦应行** on RedNote 🔍
