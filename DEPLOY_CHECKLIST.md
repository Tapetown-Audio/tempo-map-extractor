# Deploy Checklist for `tempo.tapetownstudio.com`

**HUMAN PUBLISH GATE:** Do NOT run live deploy or touch Cloudflare / Wix DNS until Rasmus gives explicit approval.

Follows the exact same pattern as `phase.tapetownstudio.com`, `prep.tapetownstudio.com`, `sessions.tapetownstudio.com`, and `indielabels.tapetownstudio.com`: an asset-only Cloudflare Worker on account `5424c0e3f10e1e38d1033d320c68ff75`, a Cloudflare for SaaS custom hostname on the `tapetownrecords.com` zone, and one CNAME in the Wix DNS zone of `tapetownstudio.com`.

Never modify the existing `artists-origin.tapetownrecords.com` fallback origin, `artists.tapetownstudio.com`, `phase.tapetownstudio.com`, `prep.tapetownstudio.com`, `sessions.tapetownstudio.com`, `indielabels.tapetownstudio.com`, or any other existing DNS record.

---

## 1. Local Pre-Deploy Verification

```sh
cd "/Users/tapetown/Documents/Gemini/Tapetown/Tapetown GEO/repos/tempo-map-extractor"
npm test
npm run build
```

Confirm:
- All 9 unit tests in `packages/core` pass.
- `site/public/core/` is freshly synced from `packages/core/src/`.
- Local preview verified in browser (`npm run dev` -> `http://127.0.0.1:8791`).

---

## 2. Create Cloudflare for SaaS Custom Hostname (`tapetownrecords.com` zone)

In the Cloudflare dashboard (`francescomesalive@gmail.com`, account `5424c0e3f10e1e38d1033d320c68ff75`):
1. Open zone **tapetownrecords.com** -> **SSL/TLS** -> **Custom Hostnames** -> **Add Custom Hostname**.
2. Hostname: `tempo.tapetownstudio.com`
3. Certificate: provided by Cloudflare, **HTTP validation**, default origin server (`artists-origin.tapetownrecords.com`), default minimum TLS.
4. Status starts as `pending` until Step 4's CNAME propagates.

---

## 3. Deploy Cloudflare Worker (`tapetown-tempo-map`)

```sh
cd "/Users/tapetown/Documents/Gemini/Tapetown/Tapetown GEO/repos/tempo-map-extractor/site"
npx wrangler whoami   # Confirm account 5424c0e3f10e1e38d1033d320c68ff75
npx wrangler deploy
```

Confirm Wrangler lists route `tempo.tapetownstudio.com/*` on zone `tapetownrecords.com` and the `workers.dev` URL responds `200`.

---

## 4. Add One CNAME in Wix DNS (`tapetownstudio.com`)

1. Take a pre-write JSON snapshot of the Wix DNS zone (`GET https://www.wixapis.com/domains/v1/dns-zones/tapetownstudio.com`).
2. Add one CNAME record:
   - Type: `CNAME`
   - Host: `tempo.tapetownstudio.com`
   - Value: `artists-origin.tapetownrecords.com` (matching `phase.`, `prep.`, `sessions.`, and `indielabels.`)
3. Wait 1 to 5 minutes for Cloudflare HTTP DCV SSL certificate issuance to flip to `Active`.

---

## 5. Post-Deploy Checks

- `curl -I https://tempo.tapetownstudio.com/` -> `HTTP/2 200`
- `curl -I https://tempo.tapetownstudio.com/llms.txt` -> `HTTP/2 200`
- `curl -I https://tempo.tapetownstudio.com/sitemap.xml` -> `HTTP/2 200`
- `curl -I https://tempo.tapetownstudio.com/robots.txt` -> `HTTP/2 200`
- Submit `https://tempo.tapetownstudio.com/sitemap.xml` in Google Search Console (`sc-domain:tapetownstudio.com`) and Bing Webmaster Tools.
- Optionally cross-link `tempo.tapetownstudio.com` from `tapetownstudio.com` (`/online-mixing`, `/live-recording-mixing`) and sister subdomains once live.
