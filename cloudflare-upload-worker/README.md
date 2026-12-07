# NOVA Cloudflare Upload Worker scaffolding

## Status
Receiver + validation + R2 storage + callback scaffolding.  
**Not a complete social uploader.** `uploadOfficial` currently returns `not_implemented`.  
No Snapchat. No arbitrary proxy. No real-device fingerprints. No cookie automation.  
Use official APIs; do not use cookie/scraping automation against platform rules.

## Receive
```http
POST /upload
Content-Type: multipart/form-data
Authorization: Bearer <UPLOAD_TOKEN>
```
Fields:
- `video` or `file`
- `photos`, `photo`, `images`
- `metadata` JSON: `title`, `description`, `caption`, `tags[15]`, `hashtags[5]`, `platforms`
- `callback_url`, `callback_token`

`platforms`: `youtube`, `tiktok`, `facebook`, `instagram`, `snapchat`.  
`snapchat` accepted but not implemented. 

## Report
```json
{
  "job_id": "...",
  "status": "completed",
  "results": [{ "platform": "facebook", "success": false, "status": "not_implemented" }],
  "updated_at": 0,
  "video_key": null,
  "photos": []
}
```
POST to `callback_url`, `x-token`, `Authorization`.

## Deploy
```powershell
cd cloudflare-upload-worker
npx wrangler deploy
```
Required secrets/vars are documented in `src/index.js`.  
No secrets printed.
