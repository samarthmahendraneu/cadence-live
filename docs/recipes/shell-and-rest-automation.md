# Recipe: Shell & REST API Automation (`curl` + `cadence` CLI)

Cadence exposes both a scriptable CLI (`cadence --json`) and a loopback REST API (`/api/v1/*`) secured with Bearer tokens and strict Host/Origin validation.

## 1. Check Health & Inspect Tracks

```bash
# Unauthenticated health (reports honest liveAttached / simulated state)
curl -s http://127.0.0.1:38421/api/v1/health | jq .

# List tracks & clips
TOKEN="cad_adm_your_token"
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:38421/api/v1/tracks | jq .
```

## 2. Run Pre-FX Audio DSP Inspection

```bash
TRACK_ID="trk_1004"
curl -s -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:38421/api/v1/tracks/$TRACK_ID/audio-analysis" | jq '{rmsDbfs, peakDbfs, clippedSamples, spectralBalance}'
```

## 3. Export a Clip as a Standard MIDI File (`.mid`)

```bash
CLIP_ID="mclip_1001"
curl -s -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:38421/api/v1/clips/$TRACK_ID/$CLIP_ID/midi" \
  -o exported.mid

cadence midi inspect exported.mid --json
```

## 4. Create a Track & Clip from a Script

```bash
curl -s -X POST \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"track_id":"trk_1003","name":"API Bass","startTime":0,"duration":8,"notes":[{"pitch":36,"startTime":0,"duration":1,"velocity":105},{"pitch":39,"startTime":2,"duration":1,"velocity":98}]}' \
  http://127.0.0.1:38421/api/v1/tracks/trk_1003/clips | jq .
```
