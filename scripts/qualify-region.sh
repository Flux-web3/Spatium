#!/usr/bin/env bash
# SPATIUM low-impact connectivity qualification for ONE public endpoint, run from
# the location being qualified (owner machine, or the proposed cloud region).
#
# Rules (enforced here, and by `qualify:connectivity` in the operator CLI):
# - Runs only after `npm run admin -- qualify:connectivity --venue V --product P`
#   reports status "permitted" (the register must allow connectivity testing for
#   that source; Bybit needs written permission under its API Terms cl. 6.6).
# - One GET per endpoint, no retries, no loops, no concurrency, no load.
# - 403/418/429/451 are recorded and the script stops: never retried, never
#   rerouted (no VPN, proxy, alternative region or IP rotation).
# - No API key, signature or account endpoint is ever used.
# - Not a service benchmark; latency numbers are single observations only.
set -euo pipefail

usage() { echo "usage: $0 --venue binance|bybit --product spot|linear_perpetual --location-label <text> --location-kind owner_local|cloud_region --permitted-check <file-with-qualify:connectivity-output>" >&2; exit 2; }
VENUE=""; PRODUCT=""; LABEL=""; KIND=""; CHECK=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --venue) VENUE="$2"; shift 2;; --product) PRODUCT="$2"; shift 2;;
    --location-label) LABEL="$2"; shift 2;; --location-kind) KIND="$2"; shift 2;;
    --permitted-check) CHECK="$2"; shift 2;; *) usage;;
  esac
done
[[ -n "$VENUE" && -n "$PRODUCT" && -n "$LABEL" && -n "$KIND" && -n "$CHECK" ]] || usage
[[ "$KIND" == "owner_local" || "$KIND" == "cloud_region" ]] || usage
grep -q '"status": *"permitted"' "$CHECK" || { echo "Refused: $CHECK does not show qualify:connectivity status \"permitted\" for $VENUE/$PRODUCT." >&2; exit 3; }
grep -q "\"venue\": *\"$VENUE\"" "$CHECK" && grep -q "\"product\": *\"$PRODUCT\"" "$CHECK" || { echo "Refused: permission check is for a different source." >&2; exit 3; }

case "$VENUE/$PRODUCT" in
  binance/spot) URL="https://api.binance.com/api/v3/time"; DOCS="https://developers.binance.com/docs/binance-spot-api-docs/rest-api";;
  binance/linear_perpetual) URL="https://fapi.binance.com/fapi/v1/time"; DOCS="https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api";;
  bybit/spot|bybit/linear_perpetual) URL="https://api.bybit.com/v5/market/time"; DOCS="https://bybit-exchange.github.io/docs/v5/market/time";;
  *) usage;;
esac
HOST="$(echo "$URL" | sed -E 's#https://([^/]+)/.*#\1#')"
STARTED="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
DNS="$(getent hosts "$HOST" | awk '{print $1}' | head -1 || true)"
OUT="$(mktemp)"; HDR="$(mktemp)"
set +e
METRICS="$(curl --silent --show-error --max-time 10 --retry 0 --proto '=https' --tlsv1.2 -D "$HDR" -o "$OUT" \
  -w '{"http_code":%{http_code},"time_namelookup":%{time_namelookup},"time_connect":%{time_connect},"time_appconnect":%{time_appconnect},"time_total":%{time_total},"remote_ip":"%{remote_ip}"}' "$URL" 2>&1)"
RC=$?
set -e
ENDED="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
LOCAL_MS="$(date -u +%s%3N)"
CODE="$(echo "$METRICS" | sed -nE 's/.*"http_code":([0-9]+).*/\1/p')"
OUTCOME="unreachable"
case "$CODE" in
  200) OUTCOME="reachable";; 403|451) OUTCOME="blocked_region";; 418) OUTCOME="banned";; 429) OUTCOME="rate_limited";; "") OUTCOME="unreachable";; *) OUTCOME="http_error";;
esac
python3 - "$VENUE" "$PRODUCT" "$LABEL" "$KIND" "$URL" "$DOCS" "$STARTED" "$ENDED" "$DNS" "$RC" "$METRICS" "$OUTCOME" "$LOCAL_MS" "$OUT" "$HDR" <<'PY'
import json, sys
venue, product, label, kind, url, docs, started, ended, dns, rc, metrics, outcome, local_ms, body_path, hdr_path = sys.argv[1:]
try:
    m = json.loads(metrics)
except Exception:
    m = {"curl_error": metrics}
headers = {}
for line in open(hdr_path, errors="replace"):
    if ":" in line:
        k, v = line.split(":", 1)
        k = k.strip().lower()
        if k in ("date", "retry-after", "x-mbx-used-weight-1m", "x-bapi-limit", "x-bapi-limit-status", "x-bapi-limit-reset-timestamp", "content-type"):
            headers[k] = v.strip()
body = open(body_path, errors="replace").read(2000)
server_ms = None
try:
    j = json.loads(body)
    server_ms = j.get("serverTime") or (int(j.get("result", {}).get("timeNano", "0")) // 1_000_000 or None)
except Exception:
    j = None
print(json.dumps({
  "kind": "spatium-region-qualification-v1", "venue": venue, "product": product, "locationLabel": label, "locationKind": kind,
  "method": "single GET of the public server-time endpoint; no retries", "url": url, "docs": docs,
  "startedAt": started, "endedAt": ended, "dnsAddress": dns or None, "curlExit": int(rc), "metrics": m, "rateLimitHeaders": headers,
  "outcome": outcome, "schemaValid": server_ms is not None, "serverTimeMs": server_ms, "localTimeMs": int(local_ms),
  "clockDifferenceMs": (int(local_ms) - int(server_ms)) if server_ms else None,
  "note": "Single observation. Not a benchmark, not an availability measurement, not a data licence."
}, indent=2))
PY
rm -f "$OUT" "$HDR"
[[ "$OUTCOME" == "reachable" ]] || exit 4
