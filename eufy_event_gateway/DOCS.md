# Eufy Mega Security

This app runs the local Eufy gateway beside Home Assistant. It signs in through Eufy's current Mega service, receives Eufy and HomeBase events continuously, and retains the last useful camera image.

## Configuration

- **Username**: the dedicated guest Eufy account shared with the required cameras.
- **Password**: that account's Eufy password.
- **Country**: the two-letter Eufy account country, such as `AU`.
- **Native camera transport**: live-view work uses the gateway-owned Mega/PPCS UDP path and does not use the separate SmartLife/Thing login or an expiring Web Portal Access PIN.
- **Verification code**: this field is always visible. Leave it empty unless Eufy requests an emailed code, then enter the code, restart once, and remove it after the app connects.

The app generates its own API token on first start and sends the private connection details to the integration through Supervisor discovery. The gateway port is not exposed to the LAN and no token needs to be copied or entered manually.

The app uses Home Assistant's host network so its local-only Eufy PPCS transport can discover a HomeBase or camera through UDP broadcast on the LAN. This access does not expose the gateway port unless you explicitly configure the optional port mapping.

The app stores its authenticated Eufy session and retained snapshots in its private `/data` volume so they survive restarts and are included in Home Assistant backups.

After the first successful discovery, the app captures one snapshot from each camera that does not already have a retained image. It handles cameras sequentially so startup does not open every live connection at once. A sleeping camera may remain blank until an event or manual stream supplies an image, but it does not block the remaining cameras.

After the app starts, open **Settings > Devices & services**. Home Assistant should show a discovered **Eufy Mega Security** integration. Select **Configure** to create its camera, detection, and HomeBase entities. The HomeBase device includes a code-free alarm panel, configured and effective guard modes, current siren state, PPCS connection diagnostics, separate eMMC and HDD or SSD storage sensors, volume controls, and alarm tone.

HomeBase commands are not optimistic. The app sends each command once, waits for its acknowledgement, and reads the device again before Home Assistant shows the new value. A HomeBase security command stops camera media using the same station before it runs. HomeBase and camera sirens expose bounded trigger and explicit stop controls when their command capability is reported.

Mega events and native camera transport use the gateway's Mega session. If Eufy requests a CAPTCHA or sends an email code, open the app's **Web UI** and complete the prompt. If the code expires or does not arrive, select **Send a new code** there and enter the code from the newest email, because each new code replaces the one before. The button counts down until it can be used, at most once a minute. The authenticated session persists in the app's private data volume, so routine upgrades and restarts do not repeat the challenge.

The gateway-only PPCS probe has produced real H.264 and JPEG bytes for the test account's wired T8210 and USB-C-powered T817L. In v0.1.14, the companion integration exposes that transport through live camera views plus `capture_snapshot` and `record_clip`. A battery camera that is asleep or out of charge can complete the handshake without sending video; record its power state before treating that result as a software failure.

## HomeBase address across VLANs

If Home Assistant and a HomeBase are on different routed networks, add a row
to **HomeBase local addresses** in the app configuration. Enter the HomeBase's
serial and its private IPv4 address, then save and restart the app. For example,
in the configuration YAML editor:

```yaml
homebase_local_addresses:
  - serial: YOUR_HOMEBASE_SERIAL
    address: 192.168.50.20
```

This directs the existing local lookup to that address for the matching HomeBase
2, HomeBase 3 or HomeBase S1. The HomeBase must still be discovered in your account
and pass the existing route and authentication checks. Your networks must permit
the normal Eufy UDP traffic in both directions. It does not add cloud-only controls
or bypass VLAN isolation. Cross-VLAN hardware operation still needs confirmation.
A firewall on the Home Assistant host can also block HomeBase replies when
both devices are on the same subnet. If camera events work but station state
or storage is unavailable, check the host firewall before changing the
HomeBase address.

Remove the row to return to the automatically reported address. Don't post your
serial, address or full configuration in a public issue.

With the provided Compose setup, add the same list to `docker/options.json`.
When launching the gateway directly, set `EUFY_GATEWAY_HOMEBASE_LOCAL_ADDRESSES` to the list
encoded as JSON. The default is `[]`. Malformed entries, duplicate serials, public
addresses, hostnames and URLs are refused without printing their values.

### Early HomeBase 2 startup recovery (experimental)

`experimental_hb2_startup_recovery` is off by default. It is limited to exact
T8140-Z/type 14 and T8210/type 7 cameras through HomeBase 2 (T8010/type 0),
using an authenticated gateway and the existing owner or shared account. The
normal live-view route must already be available to that account. This trial
does not add permissions or use another account's keys.
It tries one replacement of its own connection after six seconds when the
start was acknowledged but no video or audio arrived. It preserves the original
20-second startup budget, waits for teardown, and skips recovery while another
local view, start or recording uses the HomeBase. No camera setting is changed.

Hardware behaviour is unconfirmed. Enable the option only to test this specific
intermittent startup problem, then use an ordinary live view. If it still fails,
retain the complete `camera_stream_closed` line. Turn the option off to return
to normal startup behaviour. Live audio remains separate.


### T8171 startup recovery (experimental)

The `experimental_t8171_startup_recovery` option is off by default. It applies
to exact T8171/type 88 cameras through HomeBase 3 (T8030/type 18) on the
owning account with gateway API authentication. The gateway can replace its
own startup connection once if video arrives and stalls before a decodable
picture. It waits for the first connection to close, keeps the original
startup deadline and skips the trial while another local view or recording
uses the station.

Turn the option off to restore ordinary startup behaviour. The trial requires
confirmation on an affected start. Live video pauses after playback begins
are tracked separately.


### T8210 HomeBase 3 startup recovery (experimental)

The `experimental_t8210_hb3_startup_recovery` option is off by default. It
applies to the T8210 on channel 4 of a T8030 HomeBase 3 on the owning account
with gateway API authentication. If the station reports a wait timeout before
any audio or video, the gateway can close its own connection and try once more
within the original startup deadline. It skips the retry if another local
view or recording uses the station.

Turn the option off to restore ordinary startup behaviour. Recovery on a
physical camera still needs confirmation.
