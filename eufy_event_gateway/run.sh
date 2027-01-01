#!/bin/sh
set -eu

# Standalone Compose builds have no Supervisor-supplied version argument.
if [ -z "${EUFY_GATEWAY_VERSION:-}" ]; then
  export EUFY_GATEWAY_VERSION="$(node -p 'require("/app/package.json").version')"
fi

options=/data/options.json
token_file=/data/api_token

option() {
  jq -er --arg key "$1" '.[$key] | select(type == "string" and length > 0)' "$options"
}

export EUFY_USERNAME="$(option username)"
export EUFY_PASSWORD="$(option password)"
export EUFY_COUNTRY="$(option country)"
export EUFY_GATEWAY_HOMEBASE_LOCAL_ADDRESSES="$(jq -c '.homebase_local_addresses // []' "$options")"
export EUFY_VERIFY_CODE="$(jq -r '.verification_code // empty' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_EVENT_IMAGE_REQUEST="$(jq -r '.experimental_event_image_request // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_HOMEBASE_EVENT_IMAGES="$(jq -r '.experimental_homebase_event_images // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_E50_EVENT_PICTURES="$(jq -r '.experimental_e50_event_pictures // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_HOMEBASE_EVENT_NAMES="$(jq -r '.experimental_homebase_event_names // false' "$options")"
export EUFY_RAW_HISTORY="$(jq -r '.raw_message_history // false' "$options")"
export EUFY_GATEWAY_CAPTURE_FAILED_EVENT_IMAGES="$(jq -r '.capture_failed_event_images // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_MODEL_CONTROLS="$(jq -r '.experimental_model_controls // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_E30_LOCKS="$(jq -r '.experimental_e30_locks // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_LOCK_CONTROL="$(jq -r '.experimental_lock_control // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_NVR_CONTROLS="$(jq -r '.experimental_nvr_controls // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_NVR_LIVE="$(jq -r '.experimental_nvr_live // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_T8420_LIVE="$(jq -r '.experimental_t8420_live // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_NVR_MODE_OBSERVER="$(jq -r '.experimental_nvr_mode_observer // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_DOORBELL_RTC="$(jq -r '.experimental_doorbell_rtc // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_GENERAL_RTC="$(jq -r '.experimental_general_rtc // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_C31_LIVE_TALKBACK="$(jq -r '.experimental_c31_live_talkback // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_HB2_LIVE_TALKBACK="$(jq -r '.experimental_hb2_live_talkback // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_CLOUD_RECORDINGS="$(jq -r '.experimental_cloud_recordings // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_NVR_REGION="$(jq -r '.experimental_nvr_region // "auto"' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_T8171_STARTUP_RECOVERY="$(jq -r '.experimental_t8171_startup_recovery // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_T8210_HB3_STARTUP_RECOVERY="$(jq -r '.experimental_t8210_hb3_startup_recovery // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_HB2_STARTUP_RECOVERY="$(jq -r '.experimental_hb2_startup_recovery // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_S340_SMOOTH_LIVE="$(jq -r '.experimental_s340_smooth_live // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_FIXED_H265_RESOLUTION="$(jq -r '.experimental_fixed_h265_resolution // false' "$options")"
export EUFY_GATEWAY_EXPERIMENTAL_LOW_CPU_H265_CONVERSION="$(jq -r '.experimental_low_cpu_h265_conversion // false' "$options")"
if [ ! -s "$token_file" ]; then
  umask 077
  token_tmp="${token_file}.tmp"
  node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' > "$token_tmp"
  mv "$token_tmp" "$token_file"
fi
export EUFY_GATEWAY_API_TOKEN="$(cat "$token_file")"
export EUFY_GATEWAY_HOST=0.0.0.0
export EUFY_GATEWAY_PORT=3218
export EUFY_GATEWAY_DATA_DIR=/data/runtime
export EUFY_GATEWAY_RUN_ID="${EUFY_GATEWAY_RUN_ID:-$(node -e 'process.stdout.write(require("node:crypto").randomUUID().slice(0, 8))')}"

launcher_error() {
  timestamp="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf '%s ERROR version=%s run=%s component=launcher event=%s %s\n' \
    "$timestamp" "${EUFY_GATEWAY_VERSION:-development}" "$EUFY_GATEWAY_RUN_ID" "$1" "$2" >&2
}

node /app/dist/main.js &
gateway_pid=$!

stop_gateway() {
  kill -TERM "$gateway_pid" 2>/dev/null || true
  wait "$gateway_pid" 2>/dev/null || true
}

graceful_shutdown() {
  trap - INT TERM
  stop_gateway
  exit 0
}

trap graceful_shutdown INT TERM

attempt=0
until curl -fsS http://127.0.0.1:3218/live >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ] || ! kill -0 "$gateway_pid" 2>/dev/null; then
    launcher_error gateway_start_failed "Gateway did not become healthy"
    stop_gateway
    exit 1
  fi
  sleep 1
done

if [ -n "${SUPERVISOR_TOKEN:-}" ]; then
  gateway_host="$(hostname)"
  discovery_config="$(jq -cn \
    --arg host "$gateway_host" \
    --argjson port 3218 \
    --arg api_token "$EUFY_GATEWAY_API_TOKEN" \
    '{host:$host, port:$port, api_token:$api_token}')"
  discovery_payload="$(jq -cn \
    --arg service eufy_event_gateway \
    --argjson config "$discovery_config" \
    '{service:$service, config:$config}')"

  if ! curl -fsS \
    -H "Authorization: Bearer $SUPERVISOR_TOKEN" \
    -H "Content-Type: application/json" \
    -d "$discovery_payload" \
    http://supervisor/discovery >/dev/null 2>&1; then
    launcher_error supervisor_discovery_failed "Gateway is healthy, but Supervisor discovery failed"
  fi
fi

set +e
wait "$gateway_pid"
gateway_status=$?
set -e
exit "$gateway_status"
