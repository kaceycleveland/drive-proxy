# Drive folder proxy

A single Google user authorizes this server. Every client with the proxy bearer token can read, create, overwrite and rename ordinary files directly in one configured folder. Keep the token on trusted backends. There is no per-caller Google sign-in.

## Start

Use Node.js 20.12 or newer, preferably a supported LTS release. No dependencies are required.

1. Enable the Google Drive API in your Google Cloud project, configure OAuth consent and create an OAuth client.
2. Obtain a refresh token for the intended Google user via [Google's offline authorization flow](https://developers.google.com/identity/protocols/oauth2/web-server#offline). For a one-time setup you can register `https://developers.google.com/oauthplayground` as a redirect URI on a web client, open [OAuth Playground](https://developers.google.com/oauthplayground/), select your own OAuth credentials and offline access in settings, authorize your scope and exchange the code. Use the same client ID and secret on the server.
3. Prefer `https://www.googleapis.com/auth/drive.file` when the folder and required files are individually available to the app. Folder access alone under this scope may leave existing files inaccessible. For arbitrary existing files, use a dedicated Google user with access limited to the target data and authorize `https://www.googleapis.com/auth/drive` if needed. This broader scope covers the user's Drive, so guard the refresh token. Review [Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth).
4. Copy `.env.example` to `.env` or inject the same variables into the process. Set `DRIVE_FOLDER_ID` to the actual ID after `/folders/` in the folder URL, excluding query parameters. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REFRESH_TOKEN`. Generate a separate `PROXY_TOKEN` with `node -p "require('node:crypto').randomBytes(32).toString('hex')"`.
5. Run `npm start`. The server checks that the folder is accessible, is a folder and is outside the trash before listening. The user needs write permissions for mutations. Restart to change the folder. Defaults are `HOST=127.0.0.1` and `PORT=3000`. Use HTTPS through a trusted reverse proxy for remote access.

## HTTP API

Send `Authorization: Bearer <PROXY_TOKEN>` on every request. Use file IDs from the list or creation response. Names can be duplicated in Drive.

| Method | Path | Request and result |
| --- | --- | --- |
| GET | `/files` | Returns `files` and optional `nextPageToken`. Supply the URL-encoded token as `?pageToken=...` until absent, even after an empty page. |
| GET | `/files/{id}` | Returns file metadata. |
| GET | `/files/{id}/content` | Streams bytes as an attachment with a 30-second upstream timeout. |
| POST | `/files?name=notes.txt` | Send raw bytes and Content-Type. Creates a file and returns metadata with status 201. URL-encode the name. |
| PUT | `/files/{id}/content` | Replace all bytes while preserving the existing media type. Returns metadata. |
| PATCH | `/files/{id}` | Send JSON `{"name":"new.txt"}` with Content-Type application/json. Returns metadata. |

Uploads are buffered up to 5,000,000 bytes per request using [Drive small uploads](https://developers.google.com/workspace/drive/api/guides/manage-uploads). An empty PUT empties the file. Check the listing before retrying an interrupted POST to avoid duplicates.

PowerShell example with the proxy token in the caller's environment

```powershell
$headers = @{ Authorization = "Bearer $env:PROXY_TOKEN" }
$url = "http://127.0.0.1:3000/files"
Invoke-RestMethod $url -Headers $headers
$file = Invoke-RestMethod "${url}?name=notes.txt" -Method Post -Headers $headers -ContentType text/plain -Body "Hello"
Invoke-RestMethod "$url/$($file.id)/content" -Method Put -Headers $headers -Body "Updated"
Invoke-WebRequest "$url/$($file.id)/content" -Headers $headers -OutFile ./notes-download.txt
```

## Boundary and verification

The server fixes the list query and creation parent. It rechecks the folder on every request and fetches fresh file metadata before each ID-based operation. Only untrashed files with exactly that parent are allowed. Out-of-scope IDs return 404. Subfolders, shortcuts and Google-native files such as Docs and Sheets are excluded. Clients cannot move, delete, share or pass through arbitrary Drive parameters.

Parent checks and media operations are separate Drive calls. A concurrent move by another Drive client can race a check. The proxy sends If-Match on updates when an ETag is available, but cannot guarantee atomic parent enforcement. For strict isolation, restrict the underlying Google account's access and prevent concurrent external moves.

Run `npm test` for local HTTP tests with simulated Google responses. No credentials or live writes are needed.
