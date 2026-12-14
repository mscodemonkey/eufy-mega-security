# S100 connection check

This is an experimental prerequisite check for the exact standalone S100
(T84A1, type 151). It does not confirm that the siren works. It opens one PPCS
session, prepares its connection and closes it. No siren command is sent.

1. Enable **Experimental model controls** (`experimental_model_controls`) in
   the gateway app configuration. This option is off by default.
2. Stop live viewers, open gateway Diagnostics and select one S100.
3. Check available controls and choose **Check S100 connection (no sound)**.
4. Tick the connection-check consent and try once.
5. Share the displayed result or the complete `model_control_trial_failed`
   line. Do not repeat the check or run a sound test as part of this request.

Do not share tokens, serials, camera names or raw captures. A `prepared` result
means the negotiated key and counters were available. Physical sound and stop
behaviour remain unconfirmed.

| Failure stage | Meaning |
| --- | --- |
| `session_key` | The cloud-supplied device key was unavailable. |
| `session_connect` | The initial connection did not complete. |
| `session_prepare` | The session closed, was busy or its binding changed. |
| `session_identity` | The exact model or session route did not match. |
| `session_gateway` | No gateway key-negotiation frame arrived. |
| `session_cipher` | The negotiated key was missing or unusable. |
| `gateway_decrypt` | The gateway could not decode the outer key-negotiation message. |
| `cipher_lookup_error` | The account key lookup could not complete. |
| `cipher_missing_key` | No single usable key was returned for this connection. |
| `cipher_unwrap_failed` | The returned key material could not open the negotiation envelope. |
| `session_counter` | The session could not reserve safe command counters. |

These are gateway observations, not a diagnosis of the camera's physical state.
This check changes no encryption settings and adds no encryption fallback.

The detailed stages follow `session_cipher` and remain connection observations.
The legacy envelope has no authentication check. A wrong but well-formed private
key can therefore produce a key without triggering an unwrap failure. A
`prepared` result does not rule that out and does not prove a sound test will work.
Please use only the connection check and share its existing failure line.

## Check the legacy settings read

On an owned standalone T84A1, select **Check S100 settings read (no sound)**
instead of repeating the negotiated connection check. It uses the same
experimental opt-in, authenticated gateway, and exclusive camera selection.

The check sends one settings query. Success requires an acknowledgement of that
request and a decoded legacy-protected parameter table from the selected peer
and channel. These observations do not prove that the parameter table was
caused by the request or that the siren will work. The test returns no setting
values and sends no siren or setting-change command.

Share the displayed result, or the complete `model_control_trial_failed` line
if the read fails. The existing negotiated connection and siren trials use
their original transport.
