# Device compatibility matrix

This is the current evidence ledger for device and HomeBase combinations. It
separates gateway implementation from hardware verification. A supported path
still needs a matching developer or community test before we call that physical
combination confirmed.

The much larger, property-level reference lives in
`eufy_event_gateway/device_catalogue/`. It is organised as one JSON file per
device and includes external declarations, commands, hardware features, selectable
values, aliases, conflicts, and evidence. This document stays focused on what
the gateway has actually implemented or confirmed on hardware.

Version fields use the Eufy Mega Security app and Home Assistant integration
version. Home Assistant Core is included when it was recorded. Raw logs,
serials, credentials, snapshots, and videos stay outside the repository.

## Status values

| Status | Meaning |
| --- | --- |
| `confirmed` | The capability worked on the stated hardware topology. |
| `implemented` | The gateway path exists, but this topology still needs hardware confirmation. |
| `partial` | Some part of the capability works, with a documented limitation. |
| `unverified` | No reliable hardware result is recorded yet. |
| `unsupported` | The gateway deliberately does not expose this capability. |

## HomeBases

| Device | Eufy model and type | Discovery | Controls | Camera route | Evidence |
| --- | --- | --- | --- | --- | --- |
| HomeBase 2 | T8010, type 0 | `confirmed` | `unsupported` | `implemented` | Read-only configured and effective mode checks are implemented for reporter testing. Writes remain disabled. |
| HomeBase 3 S380 | T8030, type 18 | `confirmed` | `partial` | `confirmed` | Developer and community tests. eMMC and HDD capacity, free space and healthy status, guard mode, alarm panel, alarm tone, prompt volume 1 to 26, and siren start and stop are confirmed. A [community test](https://github.com/mscodemonkey/eufy-mega-security/issues/314#issuecomment-6873316890) on v0.1.268 confirmed alarm-volume changes from the Eufy app were reflected in Home Assistant about once a minute on that setup. Volume changes from Home Assistant, readable manual siren state, and siren stop from the Eufy app remain unconfirmed. |
| HomeBase Professional S1 | T9000, type 27 | `confirmed` | `unsupported` | `partial` | Inventory works. Experimental model controls enables a read-only Guard mode sensor when the station reports its configured mode. Hardware reporting is unconfirmed. Alarm and mode writes remain unavailable. Child-camera PPCS discovery remains unresolved for some installations. |

## Cameras

| Marketing model | Eufy model and type | HomeBase 2 | HomeBase 3 | T9000 | Direct | Current capability notes |
| --- | --- | --- | --- | --- | --- | --- |
| EufyCam 2C | T8113-Z, type 8 | `unverified` | `confirmed` | `unverified` | `unverified` | Discovery, motion and person events, snapshots, live video, motion detection control, and camera siren control confirmed by developer testing. A local camera accepted a five-second siren duration and explicit stop. |
| EufyCam 2C Pro | T8142-Z, type 15 | `confirmed` | `unverified` | `unverified` | `unverified` | Discovery, snapshots, and live video confirmed. Events need focused testing. |
| Wired Cam C31 | T817L, type 10031 | `unverified` | `confirmed` | `unverified` | `partial` | HomeBase 3 live video, snapshots, motion detection, siren, night vision, presets, AI tracking and cruise are confirmed. Exact standalone T817L also has verified presets, tracking, cruise, manual light and SD event playback through Home Assistant with complete H.264/AAC decoding and seeking. Standalone enablement, motion, recorded-audio and night-mode settings also pass fresh readback through Home Assistant. Auto, Medium and High quality controls are verified, with short decoded 720p/1080p captures. The optional ten-second continuous preview has verified local video/audio/seeking. A separate v0.1.275 report confirms video, sound and seeking after enabling Live Audio. Full continuous browsing, remaining controls, recorded-audio effects and long-view stability remain unavailable or unconfirmed. T817L121 is not covered by the standalone evidence. Battery-shaped fields are suppressed. |
| 4G LTE Cam S330 | T86P2, type 111 | `unverified` | `unverified` | `unverified` | `partial` | Discovery, motion delivery, clean retained startup JPEGs and a parsed person push are confirmed. The v0.1.275 report has severely corrupted H.265 live video and failed event-picture decoding. Other event families, battery reads, controls and T86P2121 remain unconfirmed. |
| eufyCam S330 | T8160, type 19 | `unverified` | `confirmed` | `unverified` | `unverified` | Discovery, sensors, retained images, and live video confirmed. |
| eufyCam S300 / 3C | T8161, type 23 | `unverified` | `confirmed` | `partial` | `unverified` | HomeBase 3 discovery, person events, and live video confirmed. T9000 discovery and retained snapshots confirmed, live video blocked at PPCS lookup. |
| eufyCam S3 Pro | T8162, type 26 | `unverified` | `partial` | `partial` | `unverified` | HomeBase 3 discovery, snapshots, H.265 live video, motion and person events are reporter-confirmed. T9000 discovery, person, pet, vehicle, and retained snapshots confirmed, with T9000 live video unresolved. Event-image decoding and a meaningful signal value remain unconfirmed. Home Assistant likely needs direct UDP reachability to the HomeBase, inferred from the PPCS transport and one reporter's VLAN result. |
| SoloCam C20 | T8134, type 63 | `unverified` | `confirmed` | `unverified` | `unverified` | Discovery, motion, person, and live video community-confirmed. Battery and event images need separate confirmation. |
| SoloCam E30 | T8171, type 88 | `unverified` | `partial` | `unverified` | `confirmed` | Standalone discovery, motion and person events, snapshots, H.264 video with AAC, Home Assistant HLS, motion detection, recorded-audio control, AI tracking and preset movement are hardware-confirmed on firmware 1.2.1.6. Fixed live-view quality choices produce 720p, 1080p and 2K video. Automatic quality was restored. Infrared modes are 3 Infrared on, 1 Infrared and 0 Off. Standalone SD event playback through Home Assistant supports audio and silent clips with seeking. Presets preserve saved slots and move during continuous live video. On HomeBase 3, discovery, runtime name refresh, fresh snapshots, live H.264/AAC and infrared writes are verified. Actual Home Assistant HLS delivered 40 seconds of decodable 2K video and audio without integration reload. Restoring automatic infrared required a retry. HomeBase saved event listing, complete H.264/AAC playback and signed Home Assistant playback with seeking are verified. Listing examines the first one hundred station events per day and filters completed clips owned by this camera. HomeBase preset discovery, movement to both saved target scenes and default return are verified while preserving the saved slots during continuous live video. Tracking, motion, quality and recorded-audio controls and other app settings still need gateway hardware tests. |
| SoloCam E50 | T8180, type 315 | `unverified` | `partial` | `unverified` | `unverified` | Discovery, battery readings and person alerts confirmed on five HomeBase 3 cameras with a shared account on v0.1.291. Motion-detection state was read on v0.1.296. The motion switch and media are still open in [#839](https://github.com/mscodemonkey/eufy-mega-security/issues/839). Standalone discovery and person alerts were confirmed in [#1020](https://github.com/mscodemonkey/eufy-mega-security/issues/1020). Standalone person-event pictures have a default-off owner or administrator trial and await hardware confirmation. |
| SoloCam S230 / S40 | T8124, type 62 | `unverified` | `confirmed` | `unverified` | `unverified` | Discovery and live video confirmed. Events and fresh snapshots need focused confirmation. |
| SoloCam S340 | T8170, type 48 | `unverified` | `unverified` | `partial` | `unverified` | T9000 discovery, person events, and retained snapshots confirmed. Live video unresolved. |
| eufyCam S4 | T8172, type 89 | `unverified` | `confirmed` | `partial` | `unverified` | HomeBase 3 discovery, motion, person and vehicle events, fresh snapshots, and live video confirmed. T9000 media remains blocked at PPCS lookup. |
| Solar Wall Light Cam S120 | T81A0, type 10005 | `unverified` | `confirmed` | `partial` | `confirmed` | HomeBase 3 and direct discovery, sensors, motion, retained snapshots, and live video confirmed. Fresh capture can still time out. A [T9000 report](https://github.com/mscodemonkey/eufy-mega-security/issues/27) confirmed Home Assistant discovery, battery level, charging, and temperature. Events and live video through T9000 remain unconfirmed. |
| Floodlight Cam E 2K | T8422, type 37 | `unverified` | `unverified` | `unverified` | `unverified` | Exact direct identity admitted for testing in v0.1.196 after two v0.1.194 diagnostic rows showed a ready route but rejected camera admission. Firmware, media, detections and enablement remain physically unconfirmed. Aliases are excluded. Battery-shaped readings are not separately validated. Direct event declarations are limited to motion and person. |
| Floodlight Cam E340 | T8425, type 47 | `unverified` | `unverified` | `partial` | `unverified` | Standalone firmware 1.6.4.6 has contributor-reported night vision, manual floodlight on/off and siren start/stop tests, shipped in v0.1.195. Siren timed expiry and readable state remain unconfirmed. Manual light has no independent state or automatic-expiry guarantee. Brightness, motion settings, pan/tilt, model aliases and attached routes are outside these control results. T9000 discovery, person and vehicle events, and retained snapshots confirmed. T9000 live video unresolved. |
| Floodlight Cam S330 / 2 Pro | T8423, type 38 | `unverified` | `partial` | `unverified` | `partial` | Discovery and event snapshot confirmed. Direct H.265 live video is stable in most attempts. CPU recovery after closing live view is reporter-confirmed on v0.1.117. Consistent first-open success is still awaiting confirmation. |
| Wired Wall Light Cam S100 | T84A1, type 151 | `unverified` | `unverified` | `unverified` | `partial` | Direct PPCS is confirmed. H.264 live video works on one setup, while another receives only delta slices. |
| Wall Light Cam S4 | T86C1, type 298 | `unverified` | `confirmed` | `unverified` | `unverified` | HomeBase 3 discovery, person, pet and vehicle events, aggregate motion, snapshots and live view are reporter-confirmed. Camera on/off, motion detection and Infrared and Spotlight night vision matched the Eufy app. A motion-only alert is unconfirmed. Siren, manual lighting and night vision Off are unavailable. |
| Indoor Cam Pan & Tilt | T8410, type 31 | `unverified` | `confirmed` | `unverified` | `unverified` | Sensors, retained image, and live stream confirmed. |
| Indoor Cam Pan & Tilt | T8410C, numeric type not retained | `unverified` | `confirmed` | `unverified` | `unverified` | Sensors, retained image, and live stream confirmed. |
| Indoor Cam S350 | T8416, type 105 | `unverified` | `implemented` | `partial` | `implemented` | Discovery and entities confirmed on direct Wi-Fi and T9000. T9000 live video unresolved. Privacy mode is not exposed. Separately, T8416/type 104 behind T8N00 has contributor-tested pan, zoom, streaming quality and AI tracking on two cameras, firmware 1.5.6.4, 4 November 2026, shipped in v0.1.242, owner-only and off by default. See [NVR live controls](NVR_LIVE_CONTROLS.md). |
| Indoor Cam E30 4K | T8417, type 105 | `unverified` | `implemented` | `unverified` | `confirmed` | On 2026-12-13, easilo confirmed native H.265 live video and audible AAC on direct Wi-Fi with **Live audio** enabled in Home Assistant. This result excludes T8417121 and HomeBase routes. |
| Indoor Cam 2K | T8400, type 30 | `unverified` | `implemented` | `unverified` | `unverified` | Admission added in v0.1.63. Awaiting hardware confirmation. |
| Indoor Cam 2K Pan&Tilt | T8419, type 10009 | `unverified` | `implemented` | `unverified` | `unverified` | Admission added in v0.1.63. Awaiting hardware confirmation. |
| Indoor Cam C220 | T8W11C, type 10010 | `unverified` | `implemented` | `unverified` | `unverified` | Admitted as ready to test in v0.1.118. Inventory battery reads are reported. Live media is unavailable without a ready route. Hardware discovery, events and snapshots await confirmation. The separate exact T8W11C/type 10008 is admitted for testing in v0.1.196 after a direct Wi-Fi report on firmware 4.0.9.4. Its media, detections and controls remain hardware-unconfirmed; type 10008 aliases stay unadmitted. |
| eufyCam C37 | T814X, type 10037 | `unverified` | `implemented` | `unverified` | `unverified` | Admission added through a ready HomeBase 3 route. Hardware confirmation is outstanding. |
| eufyCam E40 | T8144, type 49 | `implemented` | `reported` | `mixed` | `reported` | HomeBase 2 discovery, fresh snapshots, and motion, person, pet, and sound events are confirmed. Chrome live view can run for more than 100 seconds after an occasional failed first attempt, while Safari freezes on its first frame. |

## Doorbells and video locks

| Marketing model | Eufy model and type | Topology | Current capability notes | Evidence |
| --- | --- | --- | --- | --- |
| Video Doorbell | T8200, type 5 | Direct or self-parented | Discovery, live view, motion and person events, a physical press, and a retained event image are reporter-confirmed on a standalone device. Fresh snapshots are unverified. A separate report of an event picture staying stale is still open. | Community, v0.1.262 and [#961](https://github.com/mscodemonkey/eufy-mega-security/issues/961). |
| Video Doorbell S330 Wired | T8203, type 93 | Standalone, verified guest account | Experimental model controls exposes a working doorbell press sensor. Live view and snapshots remain open. | Community, [v0.1.310 confirmation](https://github.com/mscodemonkey/eufy-mega-security/issues/1024). |
| Video Doorbell S4 | T8215, type 97 | HomeBase Professional S1 | Discovery, battery readings, motion, person and button-press events are reporter-confirmed on v0.1.209. Live video, snapshots and controls remain unconfirmed. | Community, gateway v0.1.209. |
| Video Doorbell S220 | T8210, type 7 | Direct, HomeBase 2, and HomeBase 3 | Live video and snapshots confirmed directly. Doorbell presses and motion detection control confirmed through HomeBase 3. One HomeBase 2 setup now has smooth playback, while another receives video data without rendering a view. | Developer and community, versions not consistently recorded. |
| Video Doorbell | T8213, type 91 | HomeBase 3 | Discovery, sensors, retained images, and live stream confirmed. | Developer, v0.1.63. |
| Video Doorbell E340 | T8214, type 94 | HomeBase 3 and HomeBase Professional S1 T9000, type 27 | T9000 discovery and entities confirmed. A reporter saw video from the correct doorbell in the opt-in Home Assistant live trial on v0.1.321. Poor picture quality, live listening and two-way talk remain open on T9000. T8030 live video has intermittent frame jumps. Motion, person, familiar-person updates, and corrected press routing are confirmed. Missing push deliveries remain under investigation. | T9000 report [#1115](https://github.com/mscodemonkey/eufy-mega-security/issues/1115), follow-up [#1150](https://github.com/mscodemonkey/eufy-mega-security/issues/1150). T8030 community reports, versions not consistently recorded. |
| Video Doorbell C30 | T8224, type 96 | Direct | Admission and doorbell press handling are implemented. With the default-off standalone doorbell option, normal live-view startup and reopening are reporter-confirmed on v0.1.191. A current JPEG from Capture snapshot is also reporter-confirmed on that version. Physical camera sleep remains unconfirmed. | Community evidence from `lsnewman`, issue #83, app/integration v0.1.59 reported; press support released in v0.1.63. |
| Familock S3 Max | T85V0, type 203 | HomeBase 3 | Discovery and main battery confirmed. H.265 media arrives, but visible playback, snapshots, doorbell events, and lock controls remain unverified or unsupported. | Community reports, versions not consistently recorded. |

## Other recognised devices

| Device | Eufy model and type | Current status |
| --- | --- | --- |
| MiniBase Chime | T8023, type 25 | Used as E340 doorbell connection metadata. No Home Assistant chime entity or settings. |
| Lock | T85D0, type 202 | Recognised as a non-camera device. Lock and access-control entities are not implemented. |

## Evidence maintenance

New evidence should record the device, topology, capability, result, date, app
version, integration version, Home Assistant Core version when available, and
the GitHub issue or user who supplied it. A release or code test can show that
the gateway path exists. Only a real device result should move a topology from
`implemented` to `confirmed`.
