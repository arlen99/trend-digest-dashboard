# Set up Cloudflare R2 for Trend Digest

You do these steps once. Do not paste any key into a chat.

## 1. Make two buckets (Cloudflare dashboard → R2 → Create bucket)

| Bucket | Example name | Public access |
|---|---|---|
| Media (videos, audio) | `trend-digest-media` | **On** |
| Private (bookmarks, saved links) | `trend-digest-private` | **Off** |

For the media bucket only: **Settings → Public access → enable the r2.dev subdomain**.
Copy the public URL. It looks like `https://pub-xxxxxxxx.r2.dev`.

## 2. Make one key (R2 → Manage R2 API Tokens → Create)

- Permission: **Object Read & Write**
- Scope: **only** the two buckets above

Copy the **Access Key ID** and the **Secret Access Key**. Cloudflare shows the secret one time.
Also copy your **Account ID** (on the R2 overview page).

Use a new key. Do not reuse the Geolocator key.

## 3. Add six values in three places

| Name | Value |
|---|---|
| `R2_ACCOUNT_ID` | your account ID |
| `R2_ACCESS_KEY_ID` | from step 2 |
| `R2_SECRET_ACCESS_KEY` | from step 2 |
| `R2_MEDIA_BUCKET` | media bucket name |
| `R2_PRIVATE_BUCKET` | private bucket name |
| `R2_PUBLIC_BASE` | the r2.dev URL, with no `/` at the end |

1. **GitHub** (for the weekly run): repository → Settings → Secrets and variables → Actions → New repository secret.
2. **Vercel** (for the dashboard): project → Settings → Environment Variables. Select Production.
3. **This Mac** (for the test): add six lines to the file `.env` in this folder, as `NAME=value`.
   Git does not upload this file.

## 4. Tell Claude

Claude then does these steps:

1. Write, read and delete one test file in each bucket.
2. Merge the branch `r2-storage` into `main` and rebuild the page. Vercel then deploys it.

## 5. After the page deploys

**Open your main device first** (the one with your newest bookmarks). Wait for "● synced".
The new store starts empty, so the first device to sync fills it. Other devices then take that copy.

## 6. After the Vercel block ends (about 23 December, estimate)

Ask Claude to copy your 5 saved links and the old videos from Vercel to R2.
Until then, old weeks play through the Instagram or TikTok embed.
