# Eufy Mega Security for Home Assistant

[Explore the device catalogue](https://mscodemonkey.github.io/eufy-mega-security/) to check features for your setup or get help with a device.

The project is maintained as an open-source gateway and Home Assistant integration. Start with the [developers start here guide](docs/DEVELOPERS_START_HERE.md) if you are new to the codebase, then use the [Mega platform reference](docs/MEGA_PLATFORM.md) for protocol and data-flow detail. The [contributor guide](CONTRIBUTING.md) covers local setup, testing, protocol boundaries, and release rules. The [file map](docs/FILE_MAP.md) explains where each part lives, and [SECURITY.md](SECURITY.md) covers private reports and secret handling.

[![My Home Assistant](https://img.shields.io/badge/Home%20Assistant-%2341BDF5.svg?style=flat&logo=home-assistant&label=My)](https://my.home-assistant.io/redirect/hacs_repository/?owner=mscodemonkey&repository=eufy-mega-security&category=integration)
[![MIT licence](https://img.shields.io/badge/licence-MIT-blue.svg)](https://github.com/mscodemonkey/eufy-mega-security/blob/main/LICENSE)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-F16061?style=for-the-badge&logo=ko-fi&logoColor=white)](https://ko-fi.com/mscodemonkey)

<p align="center">
  <img src="https://raw.githubusercontent.com/mscodemonkey/eufy-mega-security/main/custom_components/eufy_event_gateway/brand/icon.png" width="128" height="128" alt="Eufy Mega Security icon">
</p>

Reliable, event-first Home Assistant support for Eufy cameras that do not provide a permanent RTSP stream.

If you use Eufy Mega Security and fancy buying me a beer, you can support the project on [Ko-fi](https://ko-fi.com/mscodemonkey).

Motion, person, pet, vehicle, dog, crying, sound, stranger, and stranded-package detections arrive as distinct Home Assistant entities. Supported doorbells also expose a press sensor. HomeBase 3 familiar-person names appear when Eufy supplies one. Each camera keeps its last good still, while a separate **Last event image** entity retains the latest picture supplied with an event.

The original standalone Floodlight Cam T8420/type 3 has a default-off [live-video trial](docs/T8420_LIVE_TEST.md). It selects the captured alternate start only after a fresh keyless cipher-65433 response on that exact route. T8420X, other models, attached cameras and settings are excluded. The opted-in route also answers the observed exact device keepalive on channel zero. EMS playback and close/reopen remain hardware-unconfirmed.

Window Camera E10 T8404/type 314 has reporter-confirmed discovery and person detection on v0.1.246. The person event also activated the motion sensor for 10 seconds. Motion-only detection remains unconfirmed. The reporter confirmed clean ten-second H.264 clips at 1920 by 1080 on v0.1.254, including normal daylight colour. Normal HA video and close/reopen were confirmed on v0.1.255 behind Experimental NVR live video for the owner-account standalone route. The fixed live duration limit was removed in v0.1.256 while retaining viewer cleanup and a video-stall timeout. The reporter confirmed 150 seconds of normal HA HLS playback on v0.1.257, with clean decoding and closure when the viewer closed. Later plain HA and Frigate-via-HA views ended after about five minutes. A result with both parts on v0.1.260 identifies a remote hang-up after 301 seconds. Its cause remains unresolved. v0.1.261 corrects an E10 signalling keepalive-profile mismatch. On v0.1.263, the reporter observed another remote hang-up after about 297 seconds while keepalive replies and media continued. Neither ICE nor DTLS reported failure and neither side selected a relay. An immediate reopen succeeded. This narrows that observation but does not explain the remote stop or prove every reopen works. The E10 receiver now keeps a connected, actively delivering normal view alive after a session-bound signalling hang-up, with the existing video-stall deadline and viewer cleanup. On v0.1.265, two ordinary views still stopped receiving video after about 297 seconds despite that retained peer, followed by a later connection failure. The candidate is insufficient on that reported camera. The first-party call-lifetime contract remains unresolved. The warning now identifies an established-video peer failure correctly and does not extend playback. Night-time magenta tint remains observed and unresolved. Fresh snapshot capture uses that same experimental video source and the shared JPEG extractor, but an E10 snapshot result is still hardware-unconfirmed. Automatic startup snapshots stay disabled. Event pictures, audio and camera controls remain unavailable. There is no need to repeat the confirmed [private RTC clip test](docs/E10_VIDEO_TEST.md).

Changing motion detection through a HomeBase 2 temporarily interrupts live video while the gateway confirms the setting. Pending live-view requests wait for that operation to finish.

Last event image uses Home Assistant's `image` domain, so it does not create a second camera tile on the automatic Security page. It remains available on the device page and in manually added picture cards. Upgraded installations keep their old event-image camera entities hidden for compatibility with existing dashboard cards and automations. These entries are not deleted or disabled. The main camera uses a retained picture while video is idle, with an explicit waiting image only when no picture has ever been captured. Before the first event picture arrives, this entity can fall back to the latest retained snapshot, which may update during live view. That does not represent a new detection. Eufy's Efficient notification mode may omit event pictures. Check the camera's notification style if detections arrive without pictures.

Camera attributes include reported audio configuration and, when supplied, image rotation, status-indicator and sound-detection settings. These are read-only inventory settings, not live hardware verification. Missing or unrecognized values remain absent. Reading them does not wake a camera or offer a new control.

T9000 Pro HomeBase and T8N00 NVR discovery and retained pictures remain separate from live-media support. These stations use the alternate RTC route rather than the gateway's PPCS route. The default-off NVR option enables normal Home Assistant live view for T8E00 through T8N00 or T9000, and T8140-Z through T9000 when the binding checks pass. T8416 through T8N00 has a separate owner-only path requiring the experimental control options, with contributor-tested controls on two S350 cameras. Other pairings remain unavailable or limited to diagnostic tests. See the [NVR video section](#experimental-nvr-video-test) for exact types and conditions.

Exact T8214/type 94 through T8030/type 18 also offers a disabled-by-default [Main lens (Experimental) camera](docs/E340_MAIN_LENS.md). It crops retained snapshots and video only for the reported 1600×2200 stacked layout. Other layouts fail without borrowing the combined image. The normal camera remains available, and hardware results are unconfirmed.

T8210 and T8214 also expose reported HomeBase chime, mechanical chime, WDR and chime-volume settings when supplied. T8210 exposes live-view quality ranks (0 Auto, 1 Low, 2 Medium, 3 High) and the associated high-compression setting. These attributes report configuration only. They do not change the chime, image processing or stream format, and are not inferred for other doorbells.

T8170 exposes its reported working mode, clip duration, interval between clips and stop-when-motion-ends setting. The recording settings describe the camera's Customize Recording policy, not the gateway's recording service or proof of a completed clip. They remain read-only and are not inferred for other models.

Optional camera attributes include the device's secondary firmware and explicit firmware-update flag. Missing flags remain unknown. T8214 ringtone volume is separate from chime volume. T8410 sound sensitivity and sound type are reported only for that model. T8170 exposes separate streaming and active-mode recording quality ranks, plus reported solar intensity and the rolling 24-hour solar-contribution flag. Solar intensity is unitless and is not displayed as a percentage. These reads do not add setters, install firmware, start recordings or verify physical audio, video or solar output.

The exact eufyCam 2C T8113-Z/type 8 now has an opt-in [HomeBase 2 sensitivity trial](docs/HB2_2C_SENSITIVITY.md). Its physical behaviour is unconfirmed. It is labelled experimental and requires fresh setting readback.

The HomeBase 3 connected SoloCam E30 T8171/type 88 also has an opt-in [camera-enable, recording-audio and tracking trial](docs/ATTACHED_E30_CONTROLS.md). Each setting remains unavailable until its own value is reported. Physical behaviour is unconfirmed.

An opt-in [HomeBase 2 volume trial](docs/HB2_VOLUME_TRIAL.md) exposes each volume only after its own local value is reported. It retains normal HomeBase number identities and requires fresh account and command confirmation. Physical behaviour is unconfirmed.

An exact HomeBase 3 attached 2C also has a disabled experimental [manual spotlight](docs/T8113_HB3_SPOTLIGHT.md). Its on command owns a shared live-source lease rather than requiring a separately opened viewer. On from idle, staying on and off have been confirmed on the exact owned route. The existing live-source maximum lifetime still applies.

T8171 exposes reported live-view and recording quality, notification style, and standalone controls for infrared mode, motion detection, live-view quality, recorded audio and AI tracking. T8425 exposes watermark mode and anti-theft detection configuration. T8170 exposes its reported spotlight-enable switch and raw motion-sensitivity value. The spotlight switch does not say whether its lamp is currently illuminated, and notification style does not prove delivery. These settings are not inferred for another model merely because it reports the same parameter number.

The exact standalone Wired Cam C31 T817L, type 10031 on channel zero, also exposes camera enablement, motion detection, night vision, recorded audio and live-view quality controls. Its quality choices are Auto, Medium and High. Additional admitted preferences provide microphone and speaker switches, speaker volume, image rotation, watermark, pre-recording, sound detection, status LED, recording quality, sound sensitivity/type/round-look, enhanced lighting, light brightness and notification spacing. Each requires a known baseline and fresh camera readback. Short captures confirm 720p at Medium and 1080p at High. Three one-minute EMS checks did not reproduce the earlier post-start stall, whose separate case is closed as not reproduced. A permanent repair and rare-startup recovery remain unconfirmed. An optional [ten-second continuous-recording preview](docs/C31_CONTINUOUS_RECORDING_PREVIEW.md) retrieves existing footage. Video, sound and seeking were verified on one standalone C31. A separate reporter confirmed video, sound and seeking on v0.1.275 after enabling Live Audio. Full continuous-footage browsing is unavailable. These standalone controls do not establish support for T817L121 or change C31 HomeBase routing.

The same exact standalone C31 supports RTSP publication and continuous-recording switches. RTSP on/off was verified through Home Assistant with a decoded 1080p video and AAC stream, then a rejected connection after off. Its RTSP timestamps can jump backwards, so an external RTSP consumer may need wallclock timestamps. The gateway continues using PPCS for live video. Continuous-recording switch readback is verified. A separate experimental [ten-second continuous-recording preview](docs/C31_CONTINUOUS_RECORDING_PREVIEW.md) has confirmed video, audio and seeking on standalone T817L/type 10031, including a reporter result on v0.1.275. General continuous-footage browsing remains unavailable, and the preview does not qualify T817L121 or HomeBase connections.

The C31 also supports `eufy_event_gateway.play_audio`. Select its camera entity and supply an allowlisted Home Assistant filename containing AAC-LC audio at 16 kHz, mono, in ADTS format. Clips are limited to 20 seconds and 320 KB. The speaker must be enabled. A four-second tone played through the actual Home Assistant service was physically confirmed. This service plays a prepared file. Live microphone talkback is not available.

Saved event playback is available for the SoloCam E30 T8171, both standalone with microSD and attached to HomeBase 3, and the standalone Wired Cam C31 T817L (type 10031, channel zero). Open **Media > Eufy recordings**, choose the camera, then a day and clip. The browser shows the last fourteen days. Standalone queries return up to one hundred completed local event clips per day. HomeBase queries examine the first one hundred station events per day and filter this camera’s completed clips. Close live view before browsing recordings, including views of other cameras sharing the HomeBase. Playback includes recorded audio when present and supports silent clips and seeking. Preparing a clip downloads and verifies it before playback, so the first selection can take a little time. Prepared clips expire after ten minutes. Select the clip again to reload it. This does not expose continuous recordings, format the card or delete clips. Standalone C31 and HomeBase E30 playback have been verified with complete video and audio through Home Assistant. C31 HomeBase playback and the T817L121 variant remain unverified.

An opt-in [HomeBase 3 saved-playback trial](docs/HOMEBASE_SAVED_PLAYBACK_TRIAL.md) adds the exact 2C T8113-Z/type 8 and T8210/type 7 routes. It requires authenticated owner or administrator access and preserves camera-specific recording ownership. Playback on these routes is unconfirmed.

Supported child sensors receive validated contact and telemetry updates from the existing HomeBase refresh. While a requested HomeBase camera session is open, matching contact notifications can also update a known sensor without waiting for cloud push. This is passive observation, not an always-on sensor subscription. It doesn't open a connection, wake a sensor or change phone-notification settings.

The exact Baby Monitor E21 T8354, Mega type 86 in `eufy_care`, has experimental camera and care-event support. Crying, sound, motion, pet, activity, care-area and temperature notifications use the existing push receiver. Event pictures and reported room settings are passive. Explicit live view, live audio and confirmed preference controls require the default-off `experimental_model_controls` option. Controls additionally require an API token and the configured owner account. No E21 media opens at startup. Physical behaviour is still unconfirmed. See [the E21 trial guide](docs/E21_TEST.md) for the supported settings and limits.

> [!IMPORTANT]
> This is an early community project built against real EufyCam 2C, HomeBase 3, and Doorbell hardware. It is not affiliated with Anker or Eufy and should not be your only security system.

## Device support

Green ticks mark behaviour tested on real hardware. Amber marks features we have developed but still need to verify. A tick does not mean every feature of a device is supported.

### HomeBase

- ✅ HomeBase 3 S380 / T8030: confirmed as the parent of working camera setups. Community hardware tests confirmed eMMC and HDD capacity, free space and healthy status, alarm-panel state, guard-mode switching, alarm-tone selection, prompt volume from 1 to 26, and siren start, timed stop and explicit stop.
- 🟠 HomeBase 3 S380 / T8030: a [community test](https://github.com/mscodemonkey/eufy-mega-security/issues/314#issuecomment-6873316890) on v0.1.268 confirmed that alarm-volume changes made in the Eufy app appeared in Home Assistant about once a minute on that setup. Volume changes made from Home Assistant, readable manual siren state, siren stop from the Eufy app, and Away and Schedule guard modes still need focused confirmation.
- 🟠 HomeBase 2 T8010: discovered as a read-only HomeBase with firmware,
  inventory availability, and child-camera route readiness. HomeBase 3 alarm,
  guard-mode, storage, volume, and tone controls remain hidden until the T8010
  station protocol is verified on real hardware.
- 🟠 HomeBase Professional S1 T9000: inventory discovery is confirmed. The default-off RTC route has reporter-confirmed normal T8E00 PTZ-lens video on v0.1.243 and successful T8172, T8140 and T8140-Z starts on v0.1.248. The reporter confirmed normal switching after the first HA view closes. The final retry waiting for the previous view to close is reporter-confirmed on v0.1.255 in [#730](https://github.com/mscodemonkey/eufy-mega-security/issues/730). Additional viewers sharing a running T8172 are confirmed on v0.1.260 in [#731](https://github.com/mscodemonkey/eufy-mega-security/issues/731). A separate report says switching cameras also changes an untouched viewer's picture, tracked in [#763](https://github.com/mscodemonkey/eufy-mega-security/issues/763). Fixed-lens selection, the earlier 49-second `peer_failed` closure and T8030-style station controls remain separate gaps. PPCS lookup failures on other pairings do not describe these working RTC routes.

### NVR

- 🟠 NVR S4 Max T8N00: inventory discovery and read-only configured guard-mode reporting are implemented, with periodic refresh confirmed on hardware. A reporter confirmed that the default-off background watcher on v0.1.225 began listening within six seconds and HA followed a mode change within one second without live view. The reporter also confirmed the released watcher through a scheduled transition, inventory refreshes and live-view closure on v0.1.240. A reporter also confirmed T8E00 RTC views of about a minute and reopening on v0.1.163, with startup delay and initially accelerated playback still reported. On v0.1.262, a reporter confirmed simultaneous T8E00 Fixed and Movable shared 720p panes for 2.5 minutes, correct physical lens selection, continued Movable playback for 83 seconds after Fixed closed, and one final shared-call close in [#433](https://github.com/mscodemonkey/eufy-mega-security/issues/433). Longer playback remains unconfirmed. Two T8416/type 104 cameras on firmware 1.5.6.4 have contributor-tested pan, zoom, quality and AI-tracking controls on the owner-only NVR route. Night vision has readback evidence only. Camera-power and Schedule guard-mode trials remain default-off. One T8E00/type 301 through T8N00/type 300 reporter observed physical power off/on and restored on state in three runs on v0.1.188. Later versions are not separately confirmed, and the guard-mode trial remains physically unconfirmed. Optional NVR Layout cameras and doorbell participation in multi-view are implemented in v0.1.289, with hardware confirmation still outstanding in [#871](https://github.com/mscodemonkey/eufy-mega-security/issues/871). Normal arm/disarm, storage diagnostics and automatic fresh snapshots remain unavailable.

### Cameras

- 🟠 SoloCam E50 T8180/type 315: a reporter confirmed discovery, battery readings and person alerts for five cameras on HomeBase 3 with a shared account on v0.1.291. v0.1.296 also read their current motion-detection setting. The motion switch, live view, event pictures, recordings, motion-only alerts and named recognition are still open in [#839](https://github.com/mscodemonkey/eufy-mega-security/issues/839). For a standalone E50, [#1020](https://github.com/mscodemonkey/eufy-mega-security/issues/1020) confirmed discovery and person alerts. The default-off Experimental SoloCam E50 event pictures option can test pictures from those alerts with the existing owner or administrator account. Picture delivery still needs confirmation.

- 🟠 Outdoor Cam E210 T8442, type 46 through HomeBase 3 T8030: camera entities, motion/person/pet/vehicle events, retained event pictures and a restricted live-video candidate are implemented. The reporter confirmed discovery, person-event pictures and H.264 live playback on three cameras with both parts on v0.1.263 in [#770](https://github.com/mscodemonkey/eufy-mega-security/issues/770). The latest report confirms person, pet and vehicle pictures and successful idle starts, while failures clustered just after restart. Vehicle entity projection and dummy battery suppression are corrected and reporter-confirmed in HA. Sound, stranger and dog events remain unconfirmed on this route. Reliable startup remains unconfirmed. Camera controls remain unavailable. A default-off Live audio (Experimental) trial is implemented, with audible playback unconfirmed. This does not qualify the standalone route.
- ✅ EufyCam 2C T8113-Z: discovery, snapshots, live video, and motion events have been confirmed on real hardware. Person events work through HomeBase 3, while the reported HomeBase 2 notification carries only generic motion evidence. The exact T8113-Z/type-8 model can receive live audio through HomeBase 2 T8010 and HomeBase 3 T8030 using the normal Live audio switch, which stays off by default. Plain T8113/type 8 is also confirmed for receive audio through HomeBase 2 T8010 only. This does not add talkback or qualify other 2C model variants.
- 🟠 eufyCam C35 T8110: Mega type 10035 is admitted through its reported HomeBase 3 route. Discovery, events, snapshots, live video, and battery entities await reporter testing.
- 🟠 eufyCam 2 Pro T8140-R: discovery, snapshots, live video, and motion events are confirmed through HomeBase 2. Battery values and person detection still need work on the reported setup.
- ✅ EufyCam 2C Pro T8142-Z: discovery, snapshots, and live video are confirmed through HomeBase 2. Event delivery still needs focused confirmation.
- ✅ Wired Cam C31 T817L: live streams, snapshots, preset discovery and movement, AI tracking, and automatic cruise produced on real hardware through HomeBase 3. Tracking and cruise are exposed as explicit actions because they do not provide readable persistent state.
- ✅ eufyCam S330 (Mega model T8160): discovered with sensors, retained images, and live streaming through HomeBase 3.
- ✅ eufyCam S300 / 3C T8161: discovery, person events, and live video are confirmed through HomeBase 3. Discovery, events, and retained snapshots are confirmed through a T9000, where live video remains blocked at PPCS lookup.
- 🟠 eufyCam S3 Pro T8162: HomeBase 3 discovery, snapshots, H.265 live video, motion and person events are reporter-confirmed. T9000 discovery, person, pet, vehicle, and retained snapshots are confirmed, with short H.265 T9000 diagnostic views now reporter-confirmed. Normal HA live-view admission is implemented for the exact T8162/type 26 and T9000/type 27 pairing behind Experimental NVR live, with ordinary HA playback now reporter-confirmed on both cameras in v0.1.269, including eight starts and no reported gaps. Live audio and controls remain unconfirmed. Event-image decoding and a meaningful signal value remain unconfirmed.
- ✅ SoloCam S220 / C20 (reported model T8134): discovery, direct H.264 live video, motion and person events, battery percentage/health/temperature/charging and camera enablement are reporter-confirmed on two direct Wi-Fi cameras, firmware 3.3.6.0, with v0.1.237. Follow-up on v0.1.241 confirms fresh snapshot capture and video-only MP4 recording. Default compatible video starts in about 1 to 3 seconds and plays stably. Native mode without faster startup took over 30 seconds and initially froze. Event pictures remain stale outside live view. The v0.1.248 diagnostic counted clear AAC from this route. Receive audio uses the existing Live audio switch, off by default. The reporter confirmed audible playback on v0.1.253, including some first views. Other first views still reach the twelve-second audio limit without sound and need reopening. Successful native audio can arrive after about ten seconds, so consistent first-view audio and faster startup remain unresolved. An exact direct-route live-quality candidate is available behind Experimental model controls, with an existing owner account, API authentication and fresh baseline/readback requirements. Physical quality changes remain unconfirmed, and talkback and other settings remain in #620. The remaining picture and receive-audio gaps are tracked in #618.
- ✅ SoloCam E30 T8171, Mega type 88: standalone discovery, detection events, snapshots, live video with audio, recorded-audio control, AI tracking and preset movement are confirmed on hardware. SD event recordings also play through Home Assistant. HomeBase 3 discovery, runtime name refresh, fresh snapshots, live video with audio and infrared controls are also hardware-tested. HomeBase saved event playback is also verified through Home Assistant, and both saved preset positions and default return are hardware-tested. Other HomeBase controls still need separate tests.
- ✅ eufyCam S4 T8172: discovery, motion, person and vehicle events, fresh snapshots, and live video are confirmed through HomeBase 3. The default-off T9000 RTC route has reporter-confirmed successful starts on v0.1.248. Cross-camera switching and sustained playback remain unconfirmed. Standalone event pictures still fail with HTTP 404 on v0.1.248 in [#325](https://github.com/mscodemonkey/eufy-mega-security/issues/325).
- 🟠 SoloCam E20 T8130, SoloCam E40 T8131, and SoloCam C210 T8B00: each exact standalone model is admitted through the direct camera handler. Discovery, events, snapshots, and live video await reporter testing.
- ✅ SoloCam S230 / S40 T8124: discovery and live video are confirmed through HomeBase 3. Events and fresh snapshots still need focused confirmation.
- 🟠 SoloCam S340 T8170: discovery, person events, and retained snapshots are confirmed through a T9000. Live video is waiting on that station's PPCS lookup result. Separately, HomeBase 3 snapshots and on-demand clips are reported at 1280x720 in [#719](https://github.com/mscodemonkey/eufy-mega-security/issues/719). Higher-resolution and telephoto captures are not yet available. The [HomeBase 3 manual-light trial](docs/S340_MANUAL_LIGHT.md) adds disabled-by-default on/off buttons. Physical light and timer behaviour remain unconfirmed.
- 🟠 4G LTE Cam S330 T86P2: discovery and motion delivery are confirmed on the direct type 111 route. A v0.1.275 report confirms two cameras, clean retained startup JPEGs and a parsed person notification, but its event picture fails to decode and H.265 live video is severely corrupted. Pet, vehicle and sound delivery, battery reads, controls and the T86P2121 alias remain hardware-unconfirmed.
- 🟠 Solar Wall Light Cam S120 T81A0: discovery, sensors, motion events, retained snapshots, and live video are confirmed. A HomeBase 3 reporter confirms sustained live video and reopening on v0.1.157. Unsupported package-detection sensors are excluded on the attached S120. Manual light controls worked on the standalone route. Through HomeBase 3, default-off Experimental light buttons are implemented, but command confirmation and reliable physical behaviour remain unresolved. Normal light control remains unavailable. The standalone T81A0 reporter in [#867](https://github.com/mscodemonkey/eufy-mega-security/issues/867) confirms HA motion works after the notification correction released in v0.1.276. Their tentative person-sensor observation remains unconfirmed. Fresh captures and clip recording still need focused confirmation.
- 🟠 Floodlight Cam E 2K T8422/type 37: exact direct-camera admission is ready for testing in v0.1.196 after two diagnostic rows exposed the missing mapping. Firmware, live video, snapshots, detection delivery and camera-enable hardware behaviour remain unconfirmed. T8422S aliases are excluded. Battery-shaped telemetry is not separately validated.
- 🟠 Floodlight Cam E340 T8425: one standalone firmware 1.6.4.6 setup reports roughly one-second live startup and clean reopening on v0.1.192. The same standalone firmware has contributor-reported night vision, manual floodlight on/off and siren start/stop tests, available in v0.1.195. Default-off standalone brightness, motion-detection and sensitivity candidates are implemented. A separate one-click pan/tilt trial is also implemented, but possible automatic tracking left its physical result uncertain. These candidates remain hardware-unconfirmed in [#470](https://github.com/mscodemonkey/eufy-mega-security/issues/470). Siren timed expiry and readable siren state remain unconfirmed. Manual light has no independent state or automatic-expiry guarantee. These control results do not cover model aliases or HomeBase-attached routes. An older standalone setup reported revisit freezes and has not been retested. Discovery, person and vehicle events, and retained snapshots are confirmed through a T9000, where live video still awaits a successful peer lookup.
- 🟠 Floodlight Camera E30 T8426: standalone discovery, fresh snapshots and video-only live view are confirmed. Default-off standalone manual light, brightness, motion-detection and sensitivity candidates are implemented but hardware-unconfirmed. They are deliberately unavailable through HomeBase 3, whose command and fresh-state contracts remain unresolved in [#481](https://github.com/mscodemonkey/eufy-mega-security/issues/481). Audio and two-way talk remain unavailable.
- 🟠 Floodlight Cam S330 / 2 Pro T8423: discovery and an event snapshot are confirmed. Direct H.265 live video is stable in most attempts. CPU recovery after closing live view is reporter-confirmed on v0.1.117. Consistent first-open success is still awaiting confirmation.
- 🟠 Wired Wall Light Cam S100 T84A1: discovery and direct PPCS are confirmed. One setup has repeated working H.264 live video, while another receives only delta slices without the codec bootstrap, so snapshots and live video remain under investigation across hardware setups.
- 🟠 Wall Light Cam S4 T86C1: discovery, person, pet and vehicle events, aggregate motion, snapshots and live view are confirmed through HomeBase 3. Camera on/off, motion detection and Infrared and Spotlight night vision matched the Eufy app. Standalone use and motion-only alerts are unverified.
- ✅ Indoor Cam Pan & Tilt T8410: discovered with sensors, a retained image, and a live stream through HomeBase 3.
- ✅ Indoor Cam Pan & Tilt T8410C: discovered with sensors, a retained image, and a live stream through HomeBase 3.
- ✅ Indoor Cam 2K T8400: direct discovery, a fresh snapshot, live video, motion and person events are reporter-confirmed on firmware 2.3.2.6 with app and integration v0.1.237. Pet, sound and vehicle events, controls and other routes remain unconfirmed.
- 🟠 Indoor Cam 2K Pan & Tilt T8419: Mega type 10009 is admitted through its reported ready route. Discovery, events, snapshots, and live video await reporter testing. Experimental directional buttons are off by default. With Experimental model controls enabled, a camera attached to a matching HomeBase 3 with a unique child channel can be tried using a shared account. Standalone cameras still require the owning account. HomeBase 3 movement remains unconfirmed. Enable one direction button and try a single step while watching the camera. Presets and return home are outside this trial.
- 🟠 Indoor Cam C220 T8W11C: Mega type 10010 is admitted as ready to test in v0.1.118. Inventory battery reads are reported. A T8W11C reporter confirmed current H.264 live video on v0.1.241 after the lifecycle corrections, with smooth playback and no two-second source or viewer gaps. Initial startup still took about ten seconds. Discovery and video are confirmed for that reported setup. Its numeric type and camera topology were not established by that result, so it does not qualify either catalogue variant. Event delivery and fresh snapshots need separate confirmation. Exact T8W11C/type 10008 is also admitted for testing in v0.1.196 after a direct Wi-Fi report on firmware 4.0.9.4. Media, detections and controls for that variant remain hardware-unconfirmed. Its baseline detection list is limited to motion and person; T8W11 and other aliases remain unadmitted at type 10008.
- 🟠 Indoor Cam S350 T8416: discovery and Home Assistant entities are confirmed on direct Wi-Fi and T9000-attached setups. There is no normal live binding through T9000. The T8N00 owner-only RTC path requires the experimental options described below. Contributor tests cover live video on a Home Assistant Green, plus pan, optical zoom, streaming quality and AI tracking on two type 104 cameras, firmware 1.5.6.4. Other hosts, firmware and model routes remain unconfirmed. Night vision has readback evidence only. These results do not qualify other routes. Privacy-mode control is not exposed.
- 🟠 Indoor Cam E30 4K T8417: standalone opt-in camera enable / privacy control is verified. Discovery and properties are confirmed. Native H.265 video and receive-only AAC audio are confirmed in Home Assistant on direct Wi-Fi for exact T8417/type 105. Turn on **Live audio** and unmute the player to hear the camera. The switch defaults to off. HomeBase-attached cameras and T8417121 are excluded from this audio path. Events and snapshots still need confirmation.
- 🟠 Baby Monitor E21 T8354: exact type 86 and `eufy_care` only. Care notifications, event pictures and reported room settings, plus opt-in direct live video/audio and freshly confirmed controls. Shared-account live video is reporter-confirmed on v0.1.262. Crying/sound delivery, event pictures, receive audio and controls still need their separate hardware confirmation.
- ✅ eufyCam C37 T814X / T814XS: Mega type 10037 is confirmed through HomeBase 3. The standalone solar variant's type 10039 is confirmed for discovery, person events, fresh snapshots, and reliable live video.
- 🟠 eufyCam T8111 original: discovery, Home Assistant entities, live video, and manual fresh snapshots are confirmed through HomeBase 3. Motion-driven event images still need confirmation. Live video through the original HomeBase T8001 uses an older RSA or derived-key protocol and is reporter-confirmed on one setup. HomeBase E T8002 keeps its existing route and is unconfirmed. That route does not use level-two media, carry audio or add controls.
- ✅ eufyCam E330 Professional T8600: discovery, fresh snapshots, live video, motion events, and person events are confirmed through HomeBase 3. Sustained H.265 playback can stutter, and battery-shaped values are suppressed because this model is mains-powered. The default-off experimental manual-light buttons have reporter-confirmed physical on/off. The reporter also confirms both buttons now complete without errors on v0.1.274, with each physical change taking about ten seconds. A readable light state is not inferred from that receipt.
- 🟠 eufyCam E40 T8144: discovery, motion, person, pet, sound events, fresh snapshots, and live video are confirmed through HomeBase 2. Chrome, Safari, and the Home Assistant iOS app have all produced sustained live video, but a newer report found intermittent first-frame failures and short sessions before a later attempt worked.

### Doorbells

- 🟠 Video Doorbell T8200: a standalone wired camera on firmware 2.354 has reporter-confirmed discovery, live view, person and motion events, a physical doorbell press that returns to off after about ten seconds, and a Last event image thumbnail with app and integration v0.1.262. This does not settle the earlier startup stutter or separate push-registration report. On-demand snapshots and the other exposed sensors remain untested on that setup.
- 🟠 Video Doorbell S330 Wired T8203: standalone doorbell presses are reporter-confirmed on a guest account with v0.1.310 and Experimental model controls enabled. See the [T8203 press trial](docs/T8203_PRESS_TRIAL.md). Live view and snapshots are tracked in [#1091](https://github.com/mscodemonkey/eufy-mega-security/issues/1091).
- 🟠 Video Doorbell S4 T8215: exact type 97 discovery, battery readings, motion, person and button-press events are reporter-confirmed through HomeBase Professional S1. Snapshots and normal live video with close/reopen are reporter-confirmed. The latest result confirms the extra Play press is no longer needed after v0.1.252. Controls and separate Chime 2 T8026 support remain unconfirmed.
- ✅ Video Doorbell T8210: live streams and snapshots produced on real hardware. One HomeBase 2 reporter now has smooth playback, while another still receives video data without a rendered view. The exact type-7 route through HomeBase 3 T8030 now supports received live audio. Actual HA HLS decoded both H.264 and AAC with the normal Live audio switch enabled. That switch stays off by default. Exact T8210/type 7 and T8140-Z/type 14 through T8010/type 0 also have a receive-only [HomeBase 2 audio trial](docs/HB2_LIVE_AUDIO.md). Its Live audio (Experimental) entity starts disabled and the audio choice starts off. It accepts checked AAC from the existing video session. Audible receive-only playback is reporter-confirmed on v0.1.270 for one T8210 and three T8140-Z cameras through T8010. Intermittent HomeBase 2 failed starts remain separate in [#854](https://github.com/mscodemonkey/eufy-mega-security/issues/854). The HomeBase 3 route can also fail before delivering any video, tracked separately in [#878](https://github.com/mscodemonkey/eufy-mega-security/issues/878). HomeBase 2 microphone talkback remains unavailable. A default-off T9000/type 27 live trial is available behind `experimental_nvr_live`. Playback on that route remains hardware-unconfirmed. See the [NVR video section](#experimental-nvr-video-test).
- 🟠 Video Doorbell T8213: discovery, sensors, retained images, and live video are confirmed through HomeBase 3. A second HomeBase 3 setup now shows live video from both lenses on v0.1.123, while fresh snapshots and longer-term reliability on that setup remain unconfirmed.
- 🟠 Video Doorbell Slim T8220: discovery and live video through HomeBase 2 are reporter-confirmed. Slow startup and continued streaming after the view closes are reported. Events, fresh snapshots, and battery values still await confirmation.
- 🟠 Video Doorbell E340 T8214: a reporter confirmed discovery, Home Assistant entities and video from the correct doorbell through HomeBase Professional S1 T9000 with the opt-in live trial on v0.1.321. Poor picture quality, live listening and two-way talk on this pairing remain open in [#1150](https://github.com/mscodemonkey/eufy-mega-security/issues/1150). A separate T8030 report confirms live video, motion, person, familiar-person updates, and restored doorbell presses, but reports intermittent frame jumps. Missing push deliveries are under investigation separately.
- 🟠 Video Doorbell C30 T8224: Mega type 96 admission, Home Assistant entities and a physical button press are reporter-confirmed. With the default-off standalone RTC option enabled on v0.1.191, three normal live-view opens started in about 7.5 to 13 seconds and reopening worked. Gateway source sessions ended about 10 seconds after the last viewer left. Fresh snapshot capture is reporter-confirmed on v0.1.191. A GB-account reporter confirmed current H.264 live video and a current HA image on v0.1.242 with the IE video service override, after Auto selected EU and was rejected. Automatic selection remains separately tracked in #619. Physical camera sleep remains unconfirmed.
- 🟠 Familock S3 Max T85V0: discovery and the main rechargeable battery are confirmed. HomeBase media arrives with H.265 startup headers, but visible playback remains unconfirmed. A T8030-attached reporter confirmed a fresh 1600 x 1600 snapshot, a doorbell press and its event-picture update on v0.1.237. Backup AA battery reporting remains unconfirmed. Lock controls are not exposed. An optional [read-only status check](docs/T85V0_STATUS_TEST.md) is available for T85V0/type 203 through HomeBase 3. Its physical behaviour remains unconfirmed.

### Standalone sensors

- ✅ Entry Sensor T8900: discovery and open or closed state are confirmed on real hardware.
- ✅ Motion Sensor T8910: discovery and motion events are confirmed through HomeBase 2 and HomeBase 3 when notifications for the sensor are enabled in the active Eufy mode. The cloud last-seen value remains unconfirmed.

### Recognised but not supported

- MiniBase Chime T8023: Eufy's inventory lists it as the E340 doorbell's parent connection. The gateway can use that connection metadata for the doorbell, but it does not create a Home Assistant entity for the chime or expose its settings.
- T85D0, Mega type 202: reported in camera-focused diagnostics, but it belongs to a non-camera device family. Lock and access-control entities are not implemented.

If a tested device behaves differently for you, [open an issue](https://github.com/mscodemonkey/eufy-mega-security/issues) with its model number and what happened. Do not post serial numbers, credentials, or verification codes.

## What it provides

For every discovered camera, the integration creates:

- a camera entity with its last good still;
- a separate Event image camera entity with the latest valid event picture;
- a motion binary sensor;
- a person binary sensor;
- pet, vehicle, dog, crying, sound, stranger, and stranded-package binary sensors;
- a last-recognized-person sensor, including the detection type and timestamp.

Cameras that report their master enablement state and have a ready PPCS control
route also get a Camera enabled switch. Camera enabled and motion-detection
service calls return after accepting background work, so an HA script can
continue without waiting for each cloud readback. Acceptance does not confirm
that a setting changed. The switch keeps its confirmed value and exposes
`setting_update_pending` until the request finishes. Controls sharing one peer
run in order. Requests expire after 120 seconds, queued work is limited, and
failed or uncertain changes produce a Home Assistant notification. No uncertain
write is automatically replayed. Fresh cloud readback still precedes publication
of a changed setting. Hardware confirmation
is still required across the reported HomeBase 2 camera families.

The T817L gets one button for every enabled preset reported by the camera,
including its default position. It also gets separate enable and disable
buttons for AI tracking and automatic cruise. These remain actions rather than
switches because the direct HomeBase route does not return their current state.
Preset movement is sent once and is never retried when the camera moves without
returning a command acknowledgement.

Direct T8420/type 3 cameras expose only motion detection. Direct T8224/type 96 and T8422/type 37 expose motion and person detection. Unsupported existing detection entries are preserved but disabled by the integration, so automations using them stop receiving those states. Care-monitor sensor entities remain unchanged. User and device disable choices are preserved.

Supported doorbells also get a Doorbell binary sensor. A bell press turns it on
for 10 seconds, so an automation can catch the press without opening a video stream.

Cameras and doorbells that report Mega battery fields also get battery percentage,
charging, health, temperature, and days-since-last-charging entities for the fields that device supplies.
Known mains-powered models with dummy battery values do not get battery entities.

Standalone sensors get entities only for capabilities they report. The first
supported set covers entry-sensor open/closed state, PIR motion, battery percentage,
and last-seen time. Contact and motion pushes update Home Assistant immediately,
and the gateway refreshes the inventory-backed readings every 60 seconds. The
T8900 contact path is confirmed on installed hardware. T8910 motion pushes are
confirmed through HomeBase 2 when notifications are enabled for the sensor in
the active Eufy mode. Its inventory-backed last-seen value remains unconfirmed.
A default-off [read-only cloud motion-time check](docs/T8910_CLOUD_MOTION_TEST.md)
compares a separate parameter source. It does not establish phone-independent motion.
The exact T8354/type 86 E21 also gets care notification entities. They follow the push receiver and expire after 10 seconds. Off means no recent notification is retained. Its existing crying and sound entity IDs stay the same, and camera admission does not create duplicate detection entities.

The integration also defines three Home Assistant actions for on-demand streaming:

- `eufy_event_gateway.capture_snapshot` requests a fresh frame from a camera with a supported live transport;
- `eufy_event_gateway.record_clip` records from a camera with a supported live transport;
- `eufy_event_gateway.get_stream_url` starts Home Assistant's HLS provider and returns a temporary URL for an automation, local restreamer, or compatible player.

Live viewing uses the gateway-owned Eufy Mega/PPCS transport. The gateway does not use the separate SmartLife/Thing login or an expiring Web Portal Access PIN. The transport has produced real stream and snapshot bytes from both a wired T8210 and USB-C-powered T817L, and v0.1.14 exposes it through the Home Assistant camera entities.

Home Assistant and the HomeBase need local network reachability in both
directions. If camera events or live view work but HomeBase state and storage
stay unavailable, check the firewall on the Home Assistant host as well as
any router or VLAN firewall between the two devices. This can happen even on
the same subnet. A `station_refresh_unavailable` log with `data_datagrams=0`
is consistent with a blocked reply, but can have other causes.

On one routed setup, rules limited to the two hosts restored state and
storage. On a flat network, a rule allowing the HomeBase to reach the Home
Assistant host resolved the same symptom. These reports establish the
host-to-host boundary. The exact required port list remains unconfirmed.

The actions work in Home Assistant automations and through Node-RED's Home Assistant Action node. An importable example is included in [`examples/node-red-gate-and-motion.json`](examples/node-red-gate-and-motion.json).

### Read saved E30 event times from HomeBase S1

In Home Assistant, open **Developer Tools → Actions**, select **List saved
event history** (`eufy_event_gateway.list_saved_event_history`), and choose the
Indoor Cam E30 camera entity. This action is available from v0.1.288 for an
owned T8417 attached to HomeBase S1 T9000. It requires experimental NVR live
and a gateway API token. Run it while the station is idle.

The response contains today's saved event times for that camera, the UTC time
when the station supplied an offset, and the trigger type when available. It
returns the newest 100 events by default. Set **Page size** (1 to 500) to
retrieve more events in one call, or **Page** (starting at 1) to read older
events from today's result. When either option is supplied, `has_more`
indicates whether the station response included more events for this camera.
`truncated` also reports when the station returned its 2,000-row limit across
all cameras, so older events may be out of reach. Each page reads the station
again and new events can shift the page boundaries. The action returns
timestamps and trigger types without starting live view or playing recordings.

## How it fits together

This repository contains two parts, and Home Assistant needs both:

1. **Eufy Mega Security app.** It signs in through Eufy's current Mega service, receives push/HomeBase events, and retains snapshots.
2. **Eufy Mega Security integration.** It turns the gateway data into normal Home Assistant camera, binary-sensor, and sensor entities.

The integration's internal Home Assistant domain remains `eufy_event_gateway` so existing entity IDs and action names keep working. The user-facing name is Eufy Mega Security.

On Home Assistant OS or Supervised, the app generates its own private API token and passes it directly to the integration through Supervisor discovery. The gateway port is closed to the LAN by default.

Experimental read-only profiles can expose reported cloud lock state and battery
for the [T8520 type-51 direct models](docs/T8520_READ_ONLY.md), the exact
[Smart Lock C210 T8502/type 180](docs/C210_READ_ONLY.md), and the exact
[Smart Lock C220 T8506/type 184](docs/C220_READ_ONLY.md). They
require Experimental model controls and offer no lock or unlock service by default.
An Experimental lock control option exists, but [no supported lock can use it yet](docs/STANDALONE_LOCK_CONTROL_TEST.md),
because EMS cannot authenticate the answers from these locks.
The T8502 and T8520 readings have been confirmed on hardware. The T8506 readings
still need confirmation. [Reporter results](https://github.com/mscodemonkey/eufy-mega-security/issues/1026)

## Before installing

Create a separate Eufy guest account and share only the Home and cameras you want Home Assistant to access. Do not use the Eufy account currently signed into your everyday mobile app; simultaneous Eufy sessions can interfere with one another.

Open the shared Home in the Eufy app while signed in as the guest account and confirm the shared devices are visible. Event delivery also depends on each device's Eufy push-notification setting. On tested HomeBase 3 hardware that setting applied to every account, and the gateway had no separate local event route when device notifications were disabled. T8910 motion sensors behind HomeBase 2 and HomeBase 3 also require notifications to be enabled for the sensor in the active Eufy mode. That setting sends the push used by the gateway and may also show the same alert on the account owner's phone.

You will need:

- Home Assistant OS or Home Assistant Supervised for the app installation below, or Docker with Compose for Home Assistant Container;
- Marketplace on Home Assistant 2026.11 or newer, HACS on older versions, or File Editor/SSH for manual installation;
- the guest account username, password, and two-letter account country code;
- the Eufy account credentials; the gateway does not use the expiring Web Portal Access PIN.

<a id="install-the-integration-with-hacs"></a>

## Install the integration with Marketplace or HACS

### Home Assistant 2026.11 or newer

Open **Settings > Marketplace** and accept its community software warning. Connect
GitHub when prompted, as custom repositories need a GitHub connection.

[Open Eufy Mega Security in Marketplace](https://my.home-assistant.io/redirect/hacs_repository/?owner=mscodemonkey&repository=eufy-mega-security&category=integration).
The link offers to add this project as a custom repository if it is not already
known. Add it as an **Integration**, then install **Eufy Mega Security** and restart
Home Assistant.

If you already installed the integration through HACS, Marketplace carries over
your installed integration and custom repository when you upgrade Home Assistant.
You do not need to uninstall or add it again.

### Home Assistant 2026.10 or older

Add the project as a custom repository in HACS:

1. Open **HACS** in Home Assistant.
2. Open the three-dot menu and choose **Custom repositories**.
3. Enter `https://github.com/mscodemonkey/eufy-mega-security`.
4. Select **Integration** as the category and add it.
5. Find **Eufy Mega Security**, choose **Download**, and restart Home Assistant.

### Updates and manual installation

After every integration update, fully restart Home Assistant so it loads the
new integration code. Updating or restarting the Eufy Mega Security app only
restarts the gateway; it does not reload the integration running inside Home
Assistant. If a release updates both parts, update the integration through
Marketplace or HACS and the app separately, then restart Home Assistant.

Marketplace installs the integration only. Install the gateway app separately
through **Settings > Apps > App Store**, as described below. Home Assistant
Container users should follow the [Docker Compose guide](docs/DOCKER_COMPOSE.md)
for the gateway instead.

For manual installation, copy `custom_components/eufy_event_gateway` into `/config/custom_components/eufy_event_gateway` and restart Home Assistant.

## Run with Home Assistant Container

Use the [Docker Compose guide](docs/DOCKER_COMPOSE.md) to build and run the
gateway separately, preserve its session and API token, and connect the custom
integration manually. Supervisor and the Home Assistant app store are not needed.

## Install the Home Assistant app

1. Open **Settings > Apps > App Store**.
2. Open the repository manager from the top-right menu.
3. Add `https://github.com/mscodemonkey/eufy-mega-security`.
4. Find **Eufy Mega Security** under the new repository and select **Install**.
5. On its **Configuration** tab, enter the dedicated Eufy guest username, password, and country code.
6. Start the app and enable **Start on boot** and **Watchdog**.

Mega events and the native camera transport use the gateway's Mega session. If Eufy requests a CAPTCHA or sends a six-digit email code, open the app's **Web UI** and complete the prompt there without restarting the app. If an email code expires or does not arrive, select **Send a new code** on the same page: the gateway signs in again on the same device and asks Eufy to email a new code. Each new code replaces the one before, so enter the newest one. The button stays greyed out, with a countdown, for a minute after each code email. The gateway stores the resulting Mega session so routine app upgrades and restarts do not repeat authentication.

As a fallback for email verification, enter the temporary code in **Verification code** and restart the app once. The gateway retains Eufy's limited pre-verification session across that restart, so the code is submitted with the token that requested it. Remove the code after the app connects. Web UI challenge answers and codes are kept in memory only; the configuration fallback keeps the code in the app's private options until you remove it. Never post credentials, verification codes, or app logs containing private account details in a GitHub issue.

On first discovery, the gateway captures one live snapshot from each camera that has no retained image. Cameras are warmed one at a time, and a sleeping or unavailable camera does not prevent the remaining cameras from starting. Later restarts reuse retained images instead of waking every camera again.

## Connect it to Home Assistant

After the app connects:

1. Open **Settings > Devices & services**.
2. A discovered **Eufy Mega Security** card should appear.
3. Select **Configure** and submit the confirmation.

The app address and generated API token are transferred privately. You do not need to copy either value.

If discovery does not appear, first confirm the app log reports a healthy gateway. Then choose **Add integration**, search for **Eufy Mega Security**, and use the manual gateway details only if you deliberately exposed a standalone gateway.

## Support logs

If Eufy rejects push registration, the app keeps cameras and snapshots available, reports push as degraded in the event-delivery diagnostics and logs, and retries a few times in the background. Events may not arrive until registration succeeds. When reporting this, send the `event=push_registration_degraded` log lines from the latest start (at most six).

Gateway log lines begin with a UTC timestamp and identify the running release, process invocation, component, and event. For example:

```text
2026-09-15T04:32:08.417Z INFO version=0.1.18 run=7f31c2ab component=provider event=connection_connected Eufy connection connected
```

The `run` value changes whenever the app process starts. It separates restarts that use the same release, while `version` distinguishes current failures from messages retained from an older app image. Inventory logs group devices by model and classification without device names or serial numbers.

New `push_received` lines show the camera model, event codes, whether the gateway recognizes the device, and how it handled the notification. `push_unparsed` means Firebase delivered a notification that the gateway could not associate with an Eufy device. Neither line includes names, serial numbers, notification text, or image URLs.

An admitted device that still needs real-hardware confirmation gets a
diagnostic **Help test this device** button. Pressing it creates a local
notification with a prefilled GitHub report. Nothing is uploaded until the
user reviews and submits that report.

For the report, open the Eufy Mega Security integration in Home Assistant and
choose **Download diagnostics**. The resulting catalogue evidence
includes model and numeric type, admission and route decisions, reported
parameter IDs, and privacy-safe push results. It excludes device names, serial
numbers, recognized person names, payloads, credentials, and account data.
Attach it with a short result for discovery, events, snapshots, and live view.
Those real-device results are what move individual catalogue capabilities from
`declared` to `tested` or `failing`.

When requesting support, copy the complete log from the most recent `gateway_start` event through the failure instead of selecting only the final error. The gateway redacts common credential fields and account email addresses, but review logs before posting them publicly.

## Automations and Node-RED

Motion, person, and supported doorbell press events are Home Assistant binary sensors, so they appear directly in Node-RED's **Events: state** node. Snapshot, recording, and HLS handoff requests are ordinary Home Assistant actions, so use an **Action** node with one of:

```text
eufy_event_gateway.capture_snapshot
eufy_event_gateway.record_clip
eufy_event_gateway.get_stream_url
```

All three actions target the camera entity. Example recording data:

```json
{
  "filename": "/media/eufy/gate_latest.mp4",
  "duration": 15
}
```

Create the target directory first and ensure the path is allowed by Home Assistant. The importable example uses JSONata to add a timestamp to each filename. Import [`examples/node-red-gate-and-motion.json`](examples/node-red-gate-and-motion.json), select your Home Assistant server, replace the example entity IDs, and deploy it.

`get_stream_url` must target one supported camera and use a response variable.
The response is keyed by camera entity ID and contains `url` and
`content_type`. The URL points to Home Assistant's HLS provider, not the private
gateway, and should be passed straight to the local consumer rather than stored.
Home Assistant invalidates it after the provider becomes idle or restarts.

Recordings are assembled by the gateway with a hard stream-start timeout and duration limit, then written atomically by Home Assistant. A failed request therefore cannot leave a partial MP4 at the requested filename.

## Camera behaviour

- Motion, person, and doorbell press notifications update their Home Assistant sensors without waking a stream.
- The last valid event image remains visible while the camera sleeps.
- Opening a camera starts its native PPCS session on demand and stops it after the configured limit, once that camera has passed the gateway proof.
- A familiar-person name appears only when HomeBase supplies an explicit identity. Generic detections such as `Someone` remain unknown.
- Powered cameras with their own RTSP feed can continue using that feed for video while this integration supplies Eufy/HomeBase detection entities.

## Live view card

The integration includes an **Eufy live view** dashboard card: live video with the camera's controls on top, such as pan and tilt, lens and zoom, night vision, quality, AI tracking and presets. It arrives with the integration, so there is nothing else to install. Add it from the card picker, or:

```yaml
type: custom:eufy-live-card
entity: camera.driveway
```

Tap **Enter fullscreen** beside the eye button to expand the picture and keep the camera controls available. Tap **Exit fullscreen** or press Escape to return to the dashboard. Tap the picture to hide or show the controls.

A camera shows only the controls it already has as entities. A movement or zoom reports that the request was sent, not that the camera moved. See [Eufy live view card](docs/LIVE_VIEW_CARD.md).

## Standalone gateway

For a failing event picture, the opt-in [private evidence capture](docs/EVENT_IMAGE_EVIDENCE.md)
can preserve a bounded response sample for a maintainer. It is separate from
ordinary Home Assistant diagnostics and must be included in your installed build.

### Gateway-only stream proof

Before enabling Home Assistant live entities, run `npm run poc:ppcs` from `eufy_event_gateway` with the gateway's existing data directory and credentials available as environment variables. The probe prints one safe JSON result per discovered camera and writes raw `.h264` plus first-frame `.jpg` files to `EUFY_PPCS_OUTPUT_DIR` (default `./poc-output`). A camera only counts as working when both byte counts are non-zero.

Home Assistant Container/Core users can run the gateway separately with Node.js 24 and FFmpeg. From `eufy_event_gateway`:

```sh
npm ci
npm run build
EUFY_USERNAME='guest@example.com' \
EUFY_PASSWORD='your-password' \
EUFY_COUNTRY='AU' \
EUFY_GATEWAY_API_TOKEN='use-a-random-secret-of-at-least-32-characters' \
EUFY_GATEWAY_HOST='0.0.0.0' \
npm start
```

Keep credentials outside source control. A non-loopback gateway refuses to start without a bearer token of at least 32 characters. Add the integration manually using the reachable gateway URL and the same token.

For development without a Eufy account:

```sh
cd eufy_event_gateway
npm ci
EUFY_GATEWAY_PROVIDER=simulated npm run dev
```

## Supported and known limitations

See [device support](#device-support) for the tested setups and features still awaiting hardware confirmation. HomeBase 3 has its own device in v0.1.21 rather than appearing as a camera.

- Eufy's cloud, push, and HomeBase protocols are undocumented and can change without notice.
- Familiar-person names depend on HomeBase recognition and are not present in every Eufy event.
- Live video uses Eufy's native camera transport. Eufy may require account verification the first time that session is created.
- The app handles authentication challenges in its Web UI, then reuses the valid Mega session across upgrades and restarts.
- Direct-camera and HomeBase-attached media routes can behave differently even for the same model, so device support records the tested topology where it matters.
- The app currently publishes source builds for `amd64` and `aarch64`; installation may take several minutes.

## Privacy and security

- Eufy credentials, sessions, generated API tokens, and snapshots stay in the app's private persistent data volume.
- The app's API port is not exposed to the LAN by default.
- Local PPCS discovery requires the app to use Home Assistant's host network so UDP broadcasts can reach Eufy devices on the LAN.
- Process liveness is checked separately from Eufy connectivity, so an email-code prompt or temporary Eufy outage does not create a restart loop.
- API, snapshot, and event endpoints require authentication when the gateway is remotely reachable.
- Diagnostics intentionally exclude passwords, access tokens, signing keys, notification text, media URLs, and raw payloads.

## Help translate Eufy Mega Security

Translations use YAML files, so you only need to translate text and open a
pull request. The release workflow generates Home Assistant's JSON files for
you. You do not need Node.js and should not generate or commit any JSON.

You will need a free GitHub account and Git installed.

1. Open <https://github.com/mscodemonkey/eufy-mega-security> and click
   **Fork** to make your own copy.
2. On your fork, click **Code** and copy the HTTPS address. Then check out the
   repository from a terminal. Replace `YOUR-USERNAME` with your GitHub
   username:

   ```sh
   git clone https://github.com/YOUR-USERNAME/eufy-mega-security.git
   cd eufy-mega-security
   git checkout -b add-language-translation
   ```

3. Copy the English source. Name the new file with the language's BCP 47 code.
   For example, Danish is `da.yaml` and Dutch is `nl.yaml`:

   ```sh
   cp custom_components/eufy_event_gateway/translation_sources/en.yaml custom_components/eufy_event_gateway/translation_sources/da.yaml
   ```

4. Open the new YAML file in a text editor and translate only the text values.
   Keep every key and placeholder such as `{medium}` unchanged.
5. Commit and push that one YAML file:

   ```sh
   git add custom_components/eufy_event_gateway/translation_sources/da.yaml
   git commit -m "Add Danish translation"
   git push -u origin add-language-translation
   ```

6. Open your fork on GitHub and click **Compare & pull request**.

GitHub Actions checks the YAML structure and placeholders on the pull request.
The generated JSON is added when the next release is prepared.

## Development

```sh
cd eufy_event_gateway
npm ci
npm run check
npm run build
docker build -t eufy-mega-security:test .
```

## Licence

[MIT](LICENSE)

Private diagnostic bundles for all discovered device families are described in
[the private diagnostics guide](docs/PRIVATE_DIAGNOSTICS.md). Media requires explicit consent and private sharing.

### Experimental HomeBase 2 startup recovery

The app option `experimental_hb2_startup_recovery` is off by default. Authenticated shared accounts can use the same normal live-view route as owning accounts. This does not add account permissions or use another account's keys. It tries
one early replacement of an acknowledged but silent T8140-Z or T8210 start
through T8010, using the existing authenticated account. It preserves the startup deadline and
skips another local view or recording. Hardware behaviour is unconfirmed.
See [the app guide](eufy_event_gateway/DOCS.md#early-homebase-2-startup-recovery-experimental).

### Experimental smooth S340 live view

The app option `experimental_s340_smooth_live` is off by default. It adds six
seconds of buffering to live transport playback for the qualified SoloCam S340
(type 88) through HomeBase 3, channel 1. The camera's original frame clock and
validated audio sample clock smooth burst delivery. It retains real media only,
with a 4 MiB and 1,024-packet queue limit. A changed source epoch, invalid clock
or overflowing queue closes that experimental viewer.

The existing audio startup wait runs before these clocks begin, so delayed
audio does not turn buffered video into a burst. Cameras without audio still
fall back to video-only playback.

An observed resolution-changing keyframe can continue on the measured frame
cadence without replaying the encoder's missing interval. The transport retains
these media timestamps even when delayed frames arrive together. Other clock
changes still stop the experimental viewer.

This is a source-qualified candidate. Physical playback and audio synchronisation
still need confirmation. Snapshots and recordings consume the original source.
Standalone installs can set `EUFY_GATEWAY_EXPERIMENTAL_S340_SMOOTH_LIVE=true`
with a configured API token. Disabling the option restores ordinary transport
playback after restarting the app.

### Experimental NVR lens cameras

For an owned T8E00 on T8N00, the existing experimental NVR controls can expose
optional **Fixed lens** and **Movable lens** camera entities. Both start disabled in HA
and require Both view. Each plays its own lens on its own NVR call, 1920x1080
H.265 with no conversion, and keeps that call while its view or recording is
active. Both panes and one ordinary view fit the NVR's call limit. The NVR ends
all of the gateway's calls when one hangs up, so a call that is no longer in use
stays connected with no camera while other calls on that NVR are, and the next
view reuses it. With H.264
compatibility on, the panes instead share one Both call and decoder as two
1280x720 H.264 panes. A reporter confirmed both shared panes playing together on v0.1.262, their physical
lens identities, continued playback after one closed and a single final call
close in [#433](https://github.com/mscodemonkey/eufy-mega-security/issues/433).
Longer playback and other camera/station pairings remain unconfirmed. See [lens entity setup and limits](docs/NVR_LIVE_CONTROLS.md#separate-lens-entities).

### Experimental NVR multi-view camera

With experimental NVR live view on, each owned T8N00 has an optional **Multi-view**
camera on the NVR's device, disabled in HA by default. The NVR stitches up to nine
of its cameras, in channel order, into one 3840x2160 H.265 picture of 1280x720
cells on a single NVR call, which the gateway passes through unconverted. Its
viewers share that call. It counts as one call in the NVR's call limit beside the
lens cameras and views, and it is unavailable with H.264 compatibility on. An S4
shows the lens chosen in its own Multi-view lens select (Fixed by default,
separate from Camera view). The E340 doorbell is left out by default, because the
NVR's grid doesn't wake it and its cell stays blank. The NVR's optional Multi-view
doorbell switch (off and disabled by default) puts it in: each multi-view then
starts the doorbell alone for a few seconds on the same call to wake it, which
uses its battery while the multi-view is watched. An NVR that refuses the stitched
start has its multi-view withdrawn, with one log line. Layouts are measured on one NVR S4 only. See
[multi-view setup and limits](docs/NVR_LIVE_CONTROLS.md#multi-view-camera).

### Experimental NVR layouts

Each owned T8N00 also has an optional **Layout** camera, disabled in HA by default,
that shows the cameras you choose as one native picture on one NVR call: one
camera on its own, two or three stacked, four in a 2x2 or five to nine in a 3x3,
chosen automatically or by its Layout select. The `set_nvr_layout` action and the
per-camera In layout selects choose the cameras, and the camera's attributes carry
the cell map a dashboard card needs. A new choice replaces the picture for every
viewer. It counts as one call in the NVR's call limit. See
[layouts on request](docs/NVR_LIVE_CONTROLS.md#layouts-on-request).

### Experimental fixed H.265 viewer resolution

The app option `experimental_fixed_h265_resolution` is off by default. When
enabled, the H.265 live-view fallback produces a fixed 1920 by 1080 H.264 output
instead of following source resolution changes. It does not alter H.264 camera
streams, retained snapshots, or saved clips.

This is a playback compatibility test. It may improve players that drop when
the source changes resolution, but it can increase transcoder work for smaller
input and reduce detail from 4K input. Turn it off after testing to restore the
existing behaviour. Standalone installs can set
`EUFY_GATEWAY_EXPERIMENTAL_FIXED_H265_RESOLUTION=true`.

### Experimental low-CPU H.265 conversion

The app option `experimental_low_cpu_h265_conversion` is off by default. It is
for hosts that cannot convert H.265 live views to H.264 as fast as the camera
sends them, so the view keeps skipping to the next keyframe. When enabled, the
conversion keeps every second picture, and every keyframe, and brings anything
taller than 720 lines down to 720, keeping its shape. It does not alter H.264
camera streams, retained snapshots, or saved clips.

The saving costs detail and smoothness in each pane:

| Source | Normal conversion | Low-CPU conversion |
| --- | --- | --- |
| Single 1920 by 1080 view, 15 pictures a second | 1920 by 1080, 15 | 1280 by 720, 7.5 |
| Single view 720 lines or fewer | unchanged size, every picture | unchanged size, every second picture |
| NVR Both view, 1280 by 1440 stacked, as one camera | each lens 1280 by 720 | 640 by 720 stacked, so each lens 640 by 360 |

With `experimental_fixed_h265_resolution` also on, the fixed 1920 by 1080 size
applies and only the picture rate is halved. The lens cameras are native, or
with H.264 compatibility have their own conversion, which this option does not change. The profile was measured only on a
Home Assistant Green with a 1080p, 15 fps S350 behind an NVR S4, where it kept
the converted view about 2.5 seconds behind live. Other cameras and hosts are
unconfirmed. Standalone installs can set
`EUFY_GATEWAY_EXPERIMENTAL_LOW_CPU_H265_CONVERSION=true`.


### Motion sensitivity and doorbell quiet hours

Home Assistant exposes a motion sensitivity number for these exact routes.
Step 1 is least sensitive. Higher steps increase sensitivity, including on
models whose native values count down.

| Model | Connection | Steps |
| --- | --- | --- |
| T8210 | HomeBase 3 | 1 to 5 |
| T8113-Z | HomeBase 3 | 1 to 7 |
| T8160-C | HomeBase 3 | 1 to 7 |
| T8171 | HomeBase 3 | 1 to 7 |
| T817L | Standalone, channel zero | 1 to 3 |

Controls appear only when the gateway has a known setting and a ready route.
Close live views before changing these settings, including views of other
cameras on the same HomeBase. Each change sends one command and waits for
fresh confirmation. If the outcome is unknown, check the Eufy app before
retrying. Other models and connections do not gain these controls.

The T8210 on HomeBase 3 also exposes a HomeBase doorbell chime switch. Turning
it off leaves motion detection, recording and Home Assistant doorbell events
enabled. It controls the HomeBase sound, not a separate wired or plug-in chime.

[Import the quiet-hours blueprint](https://my.home-assistant.io/redirect/blueprint_import/?blueprint_url=https%3A%2F%2Fgithub.com%2Fmscodemonkey%2Feufy-mega-security%2Fblob%2Fv0.1.150%2Fblueprints%2Fautomation%2Feufy_event_gateway%2Fdoorbell_quiet_hours.yaml)
and select that chime switch, then set the start and end times. The blueprint
checks the switch's dedicated chime attribute and refuses other controls.
It switches the chime off during quiet hours and on outside them. Equal times
mean no quiet interval. The automation owns this schedule and reevaluates on
Home Assistant startup, automation reload and recovery of the switch.

Times follow Home Assistant's local timezone. A clock time skipped by daylight
saving time takes effect at the next trigger or recovery. Disabling the
automation during quiet hours leaves the chime off until it is enabled manually.
Stored-setting confirmation does not establish acoustic silence or ringing,
or measure how effectively a camera detects physical motion at each step.

### Experimental Smart Lock E30

The HA device information includes the lock's own reported firmware. This inventory metadata does not refresh the lock-state observation or imply that the lock is currently reachable. Missing firmware stays unknown.

The `experimental_e30_locks` app option is off by default. Enable it only with
an API token of at least 32 characters. The trial supports one standalone E30
T85F1, type 206, on the US cloud route. Other models and regions remain disabled.

The same option admits the Lever Smart Lock C33 (T85L0, type 201) as status
only: a reported lock state binary sensor, battery, the last lock/unlock
notification (method and user) and a last keypad lockout timestamp. Privacy
mode reads as locked. No lock, unlock or settings controls are offered.
Confirmed on one C33 (firmware 1.0.8.3) on the US route.

EMS acts as an MQTT client of Eufy's cloud broker. Home Assistant receives a lock
entity and battery sensor through EMS. It does not need its own MQTT broker.
Both lock and unlock were physically confirmed on an off-door E30, with fresh
queries after each command. This does not establish behaviour under door load,
jam detection or recovery after a network outage.

Each command queries the lock first, sends at most one absolute action, and
waits for a fresh device query. It never reports an accepted MQTT message as
completed movement. An unknown outcome makes the entity unavailable. Check the
physical lock or Eufy app before trying again. Calibration, user management,
latch opening and schedule editing are not exposed.

Home Assistant also receives Auto Lock, overall notifications, locked
notifications and unlocked notifications switches, plus a Low/Medium/High
sound selector. Settings writes require the bolt to be locked. Native sound
Off is reported but makes the selector unavailable. EMS never writes Off.
The Auto-lock delay selector offers 30, 60, 90, 120, 150, 180 and 300 seconds.
Changing the delay preserves Auto Lock enablement and its schedule. Timers
outside those choices remain readable but make the selector unavailable.
Auto Lock switch changes preserve the existing delay and schedule. Notification
changes preserve every other notification bit.

Off-door tests confirmed both Auto Lock values and both lock/unlock
notification values against the restarted Eufy app. Overall notifications
were switched off through EMS and restored in the native app after the trial
stopped before its restore write. Low and Medium sound values were compared
with the app. High, timed auto-locking and these controls in Home Assistant
still need hardware confirmation.

State and battery depend on Eufy's cloud. A fresh lock or unlock notification
prompts an independent status query, sharing the existing ten-second read limit.
Enable the relevant notification in Eufy for this to work. Manual lock/unlock,
fingerprint unlock and passcode unlock have been confirmed through Home Assistant.
EMS also polls every five minutes and expires observations after six minutes.
When notifications are disabled or unavailable, an external change can therefore
take several minutes to appear. Home Assistant's recovery poll reads the EMS cache.

The lock entity exposes the latest accepted notification as `last_event_action`,
`last_event_method`, `last_event_user` and `last_event_received_at`. These can be
used in HA notification templates and automations. Methods are `manual`,
`automatic`, `keypad`, `passcode`, `fingerprint`, `app`, `temporary_passcode` or
`nfc`. The name is Eufy's reported display name, and the timestamp is gateway
receipt time. Manual turns, automatic changes and one-touch keypad locking have
no identified user. A missing name clears the previous event's name. This
message context never sets the physical lock position or refreshes its age.
It lasts for the current gateway/device binding and clears on restart or rebinding.

Enabling this feature exposes unlock to Home Assistant dashboards, automations
and any voice assistants to which you expose the entity. Review those before
enabling it.

### Experimental late familiar names

The default-off `experimental_homebase_event_names` option can check a recent
T8210/HomeBase 3 notification's exact recording for a late familiar name. It
requires gateway API authentication, skips active views and recording retrieval,
and updates the existing visit without ringing or firing another detection.
It does not repair missing notifications or event pictures. Automatic hardware
recovery remains unconfirmed. See [the diagnostic guide](docs/PRIVATE_DIAGNOSTICS.md#optional-late-familiar-names).

### Experimental model controls

The standalone Solar Wall Light Cam S120 (T81A0/type 10005) can show a read-only Guard mode sensor with this option enabled. It displays Home, Away or Disarmed when the camera reports its own mode in inventory. The affected camera still needs confirmation. See [#1014](https://github.com/mscodemonkey/eufy-mega-security/issues/1014).

Exact T8410/type 31 attached to HomeBase 3 has opt-in one-step HA pan/tilt buttons. These require an authenticated Eufy account with camera access, API authentication and a ready HomeBase route. Movement borrows a ready gateway viewer connection on that HomeBase, addressing the target camera without restarting video. With no viewer, it uses the existing isolated model-control trial lifecycle. Viewer startup, stale bindings and conflicting operations are rejected; movement is never automatically retried. Standalone cameras and T8413/T8410C are excluded.

Exact standalone T8417/type 105 (Indoor Cam E30) on direct Wi-Fi has opt-in one-step HA pan/tilt buttons. These require an authenticated Eufy account with camera access, API authentication and a ready direct route. Movement borrows a ready gateway viewer connection for that camera without restarting video, or uses an isolated control connection when idle. Viewer startup, stale bindings and conflicting operations are rejected; movement is never automatically retried. HomeBase-attached routes are excluded.

Standalone T8417/type 105 also has verified camera enable / privacy control for owners and shared admins. It requires `experimental_model_controls`, API authentication and a ready direct Wi-Fi route. Privacy closes the lens into the housing; enabling the camera opens it. HomeBase-attached routes and T8417121 are excluded.

An exact HomeBase 3 attached S340 has a separate, disabled-by-default [live-quality trial](docs/S340_LIVE_QUALITY.md). It exposes reported live preferences, including 3K, while actual capture dimensions and telephoto access remain unconfirmed.

An exact HomeBase 3 attached T8171 has a disabled-by-default [live-quality control](docs/T8171_LIVE_QUALITY.md) for its current HA live connection. Its value expires when that connection ends and does not represent a saved camera setting.

The C35 T8110/type10035 has an opt-in [camera enablement](docs/C35_CAMERA_ENABLED.md) candidate for standalone and owner-bound HomeBase 3 routes. Its switch starts disabled, sends once and requires fresh reported state. The separate [manual spotlight](docs/C35_SPOTLIGHT.md) candidate remains standalone only. Physical behaviour remains unconfirmed.

The exact standalone SoloCam S220 T8134/type63 offers an opt-in seven-step motion sensitivity number when its current value is reported. It requires the configured owner account, gateway API authentication and fresh camera confirmation. Physical sensitivity behaviour remains unconfirmed. Talkback, guard modes and the other requested settings remain separate.

The exact standalone T8426/type 87 has an opt-in [Manual floodlight light entity](docs/T8426_MANUAL_FLOODLIGHT.md). It controls the reported manual override independently of motion detection, requires the current owner account and fresh setting readback, and has no automatic-off guarantee. Physical behaviour remains unconfirmed.

The exact standalone T8425/type 47 and T8426/type 87 have an opt-in [brightness number](docs/T8425_CONTROLS.md). It requires the current owner account and a readable value, sends once and confirms independently. Physical brightness behaviour is unconfirmed. The same exact standalone models also have an opt-in motion-detection switch and five-step sensitivity number, with current-owner, fresh-baseline, single-write and independent-readback checks. Physical detection and sensitivity behaviour remain unconfirmed. Pan/tilt remains separate work.

The Floodlight Cam E340 (T8425/type 47) paired with HomeBase 3 has opt-in manual light buttons for the owning account. The trial requires gateway API authentication and an idle, ready HomeBase connection. Physical on/off behaviour remains unconfirmed. See [#997](https://github.com/mscodemonkey/eufy-mega-security/issues/997).

The app option `experimental_model_controls` is off by default. When enabled,
open `/diagnostics`, enter your gateway token, select one camera and expand
**Experimental model controls**. Choose **Check available controls**, select
one operation and its value, confirm you can observe the camera, then **Try once**.
Stop live views first. Record the original setting and restore it after testing.

Exact standalone C37 T814X/type 10037 has opt-in HA tracking and saved-position
controls, plus directional movement and spotlight trials in Diagnostics. These
require the current owner account, API authentication and a ready direct route.
The reporter confirmed tracking on and off on v0.1.257, with independent app
readback and the original setting restored. Movement, saved positions and
spotlight behaviour remain unconfirmed. See [the C37 trial guide](docs/C37_TEST.md)
for the separate confirmation and restoration requirements.

The separate [FamiLock S3 / S3 Max status check](docs/T85V0_STATUS_TEST.md) is a
read-only, source-derived test for exact T85V0/type 203 through HomeBase 3.
Its reported state and battery need comparison on actual hardware. It neither
operates the lock nor adds a normal Home Assistant lock control.

The initial exact-model trials are standalone T84A1 (type 151), T8417 (type 105)
and T8423 (type 38) motion detection, standalone T8423 spotlight enablement,
standalone T8417 and T8423 pan/tilt, and T8410 (type 31) pan/tilt through a T8030
HomeBase 3. Other models, channels and topologies remain unavailable. These trials come from official
Android model handlers. Their physical behaviour in this gateway still needs
confirmation on each model. Normal Home Assistant capability flags are unchanged.

Boolean settings require a fresh device-reported original value and matching
readback after the command. A movement acknowledgement does not prove movement.
A timeout can mean the command took effect but the reply was lost. Check the
camera in the Eufy app before retrying. Trials never automatically replay a
movement command. They refuse a peer already used by live viewing, recording
retrieval or another control operation.

The T8417 pan/tilt trial sends one directional click. Observe the camera and
manually restore its original view after testing. Stop and continuous movement
controls are unavailable, and physical movement and restoration remain unverified.

The standalone S100 T84A1 (type 151) also has an experimental **siren** trial.
Confirm you can observe the camera and stop it if needed, then choose
**Five-second sound test** and listen for sound and early stop. You can
use **Stop siren** while the test runs. The gateway attempts both stop commands
before closing its session, including after a lost start reply or graceful
shutdown. The start command requests a 30-second limit, but enforcement by this
device is unverified. If it keeps sounding, stop it in the Eufy app. Keep the
camera within reach of somebody who can observe the test.

S100 sound and stop behaviour still needs confirmation on reporter hardware.
Acknowledgements do not prove sound or silence. A failed trial can mean a reply
was lost, even if the command worked. Report whether it sounded and stopped,
plus the `model_control_trial_failed` log line on failure. A `start` failure means
start acknowledgement was not established. `primary_stop` or `secondary_stop`
means the corresponding stop was not confirmed. A late start reply cannot turn
an ambiguous start into a successful trial. Any failed start, including an
explicit rejection, sends the primary stop without waiting for its reply. The
expected failure stages are then `start,primary_stop`. A stop requested while
the connection is still being prepared is refused because no pulse has started. The normal Home Assistant siren
capability remains unavailable. NVR live video uses the separate experimental option and exact pairings documented below.

For standalone installs, set `EUFY_GATEWAY_EXPERIMENTAL_MODEL_CONTROLS=true`
and configure `EUFY_GATEWAY_API_TOKEN`. The authenticated
`GET /api/cameras/{camera}/model-control-trial` lists admitted actions.
`POST` accepts exactly `{"action":"motion","enabled":true}`,
`{"action":"spotlight","enabled":false}`,
`{"action":"siren","enabled":true}` (five-second test, false to stop), or
`{"action":"ptz","direction":"left"}` (also right, up and down).
Do not include camera identifiers or private diagnostics in public issue comments.

### Experimental general camera video test

The default-off `experimental_general_rtc` option adds a separate, consented ten-second private clip test in Diagnostics. It requires the configured account to own the camera and the camera or HomeBase to report portal RTC support. Guest accounts, NVR cameras and the T8224 doorbell are refused. Hardware behaviour is unconfirmed, and normal live view stays unchanged.

Read [the trial guide](docs/GENERAL_RTC_TEST.md) before enabling it. The Eufy live-view PIN is sent to Eufy once per dispatched attempt. The test uses battery, can take about three minutes and may keep the camera awake for about 40 seconds after capture. It does not force sign-in. An eligible video identity is captured only during a future natural sign-in.

### Experimental NVR video test

The separate [NVR camera-power test](docs/NVR_CAMERA_POWER_TEST.md) is off by
default and limited to T8E00/type 301 through T8N00/type 300. It requires
observation consent, a recorded original state and its own app option. It
attempts restoration, but a lost connection can require manual restoration.
One reporter confirmed physical off/on and restored on state for this pairing on
v0.1.188. Later versions and recovery after a connection failure have not been
separately confirmed. Normal controls stay unavailable.

The [NVR Schedule guard-mode test](docs/NVR_GUARD_MODE_TEST.md) is also off by
default and limited to the same exact pairing. It temporarily changes the whole
T8N00 from Schedule to Home, confirms fresh cloud state, and restores Schedule
with correlated state reads matching the schedule in the operator-entered NVR
timezone and byte-identical schedule data. It refuses unsafe schedule windows.
An unconfirmed restore blocks further NVR tests and live starts until restart,
and restarting does not restore the NVR. A lost connection can still require
manual restoration. Hardware behaviour is unconfirmed, and no normal alarm
control is enabled.

`experimental_nvr_live` is off by default. Enabling it adds a consented,
ten-second private video test to Diagnostics through exact T8N00/type 300 or
T9000/type 27 parents. The exact camera/model pairs are T8E00/type 301,
T8140/type 14, T8140-Z/type 14, T8113-V/type 8, T8172/type 89, T8162/type 26,
T8170/type 48, T81A0/type 10005 and T8425/type 47. T8215/type 97 has a separate exact T9000/type 27 pairing for both the video test and an opt-in HA live trial. Its first-lens media and playback remain hardware-unconfirmed. T8210/type 7 has the same kind of exact T9000/type 27 pairing. Its HomeBase 2 and HomeBase 3 routes are unchanged, and its first-lens media and playback through T9000 remain hardware-unconfirmed. T8214/type 94 through T9000/type 27 has an opt-in first-lens HA live trial and the same short private video test. A reporter confirmed video from the correct doorbell in the Home Assistant live trial on v0.1.321 in [#1115](https://github.com/mscodemonkey/eufy-mega-security/issues/1115). Poor picture quality, live listening and two-way talk remain open. Camera controls are unavailable on this trial. Disable `experimental_nvr_live` to turn the trial off. Additional diagnostic models request only
their first lens and remain hardware-unconfirmed, including non-Z T8140.

The same option also enables normal Home Assistant live view for T8E00/type 301 through T8N00/type 300 or T9000/type 27, and T8140-Z/type 14 through T9000/type 27 when the gateway's NVR binding checks pass. T8140/type 14 (non-Z), T8113-V/type 8 and T8172/type 89 through T9000/type 27 also have opt-in HA live trials using their first lens. Successful starts on those three additional routes are reporter-confirmed on v0.1.248. Sustained playback remains unconfirmed, and the separate untouched-viewer switching fault remains open in #763. Their model and numeric type must both match. T8E00/type 301 through T9000/type 27 is implemented with the same default-off option. A reporter confirmed normal HA live view using the PTZ lens on v0.1.243. Sustained playback, fresh reopening and fixed-lens selection remain unconfirmed on that pairing. The live option does not add camera controls. Existing cloud battery and firmware readings remain available when a camera uses the experimental media route. Normal live view has no per-view consent step. Anyone with Home Assistant camera access can open these cameras. The reported T8E00 views and reopening on v0.1.163 lasted about a minute, with startup delay and initially accelerated playback. T8140-Z initial and reopened video was reported on v0.1.174, with one reopened session ending after 49 seconds with `peer_failed`. That cause and sustained playback remain unconfirmed.

T8416/type 104 through T8N00/type 300 has a separate normal live path with contributor-tested S350 playback on a Home Assistant Green, requiring `experimental_nvr_live`, `experimental_model_controls`, `experimental_nvr_controls`, a configured API token, explicit camera and station ownership, and a unique camera channel. It needs owner credentials, unlike the usual guest-account recommendation. Do not switch a working gateway to your everyday owner account just to enable this experiment. Enabling the NVR controls option also makes the manual physical camera-power and Schedule guard-mode trials available. Those trials remain off by default, require their own consent and observation, and are limited to T8E00/type 301 through T8N00/type 300. The camera-power trial has a reporter-observed physical off/on and restored-on result on v0.1.188 for this pairing. Later versions are not separately confirmed. The guard-mode trial remains physically unconfirmed. T8416 live controls have the contributor results listed above, while other model/route combinations remain separate. There is no normal T8416 live binding through T9000.

During an opted-in T8N00 live connection, the gateway also listens for effective-mode changes. The connection supplies no initial mode. Its observed reading becomes unknown when that connection ends, unless a newer cloud notification supplied the reading. Configured Schedule and Geofencing remain separate from the effective mode. This receive-only path is based on a reporter's frame-layout evidence and remains unconfirmed on hardware in EMS.

The separate `experimental_nvr_mode_observer` option keeps a read-only watcher connected without opening video. It is off by default and requires a gateway API token. This first path admits one T8N00/type 300 with a uniquely bound T8E00/type 301 camera. Multiple eligible NVRs, ambiguous channels and missing ownership metadata are refused. The video and model-control options can remain off. Disable the watcher before running a manual NVR power or arming trial. When a normal live view opens on that NVR while the watcher is listening, the view takes over the watcher's connection instead of the watcher hanging up and the view calling again, because a T8N00 can ignore or half-handle a call placed just after a hang-up. The watcher returns on a later inventory check after the view closes.

The watcher learns a mode only when the NVR reports a change. It starts unknown and clears its own reading after connection loss. Reconnect delays grow from 30 seconds to five minutes, with a fresh sign token for each attempt. Authorization rejection or uncertain cleanup blocks reconnection. It also stops if its binding changes or cloud inventory cannot be verified for three minutes. It sends discovery and heartbeats only. `nvr_mode_observer_state` logs explain connection and retry progress without logging household modes or credentials. A T8N00 reporter confirmed that the v0.1.225 watcher connected and delivered one mode change without live view. The reporter subsequently confirmed the released retention correction through a scheduled transition, refresh and live-view close on v0.1.240.

This does not establish support for every NVR camera, automatic fresh snapshots, events, storage, normal station controls or arming. Retained pictures and each diagnostic result remain separate.

Update the app and integration, enable the option, open Diagnostics, enter the
gateway API token locally and load devices. Select one supported camera, expand
Experimental NVR video test, confirm private video consent and choose Try NVR
video once. Close other live viewers first. You can cancel the test, and the
connection has a hard time limit. Turn the option off after testing if you no
longer need it.

The same option also enables **Read NVR state once** in Diagnostics. Select a
camera, confirm the separate read-state consent and use that button to query
station guard settings and the selected camera's power setting. It starts no
video and changes no settings. Compare the displayed values with the Eufy app.
Missing or unrecognised values stay unknown. The query time records gateway
receipt, not proof that the appliance refreshed its own cache. Arming and
camera controls remain unavailable. If it fails, share only the
`nvr_state_trial_failed` line, keeping all private diagnostics private.

The authenticated `POST /api/cameras/{camera}/nvr-state-trial` accepts exactly
`{"consentReadState":true}`. It returns only interpreted settings, a parameter
count and query time, never raw device parameters, account information or keys.
It shares the video trial's exclusive connection and cancellation button.

The service region option accepts `auto`, `us`, `eu` or `ie`. GB-style accounts
may need `ie` even when automatic domain metadata selects `eu`. The account
country remains unchanged. Only IE has independent hardware evidence for the
join region. There is no automatic retry across regions or second login.

Check whether the clip plays and shows the selected camera. HEVC playback may
require downloading it to a compatible player. A connection or command result
alone does not confirm playback. If the test fails, share only the
`nvr_live_trial_failed` log line publicly. Keep the token and clip private.
Nothing is uploaded automatically.

This first trial does not implement FEC or retransmission recovery. NVR receive
framing, response segment echo, discovery identity fields, video command
selection, compact offers, and stop behaviour still need hardware confirmation.
Unsupported or inconsistent data fails the test instead of being treated as
working camera support.

The trial admits only the exact camera/model pairs and parents listed above. Enabling it can add an experimental inventory camera
entry to the gateway and Home Assistant. Normal streaming is available only for the exact pairings and conditions above. Other entries do not gain normal streaming or controls. Turning the option off and restarting removes it from the gateway.
Home Assistant may retain an unavailable registry entry. An entry left after an
inventory change remains a read-only placeholder and cannot start a trial if its
binding no longer matches.

The trial aborts after 82 seconds, reserving time within its 90-second safety
budget for closing the connection and reaping a cancelled media process. This
implementation limit may cancel an unusually slow connection before it can
return a full clip. It is not a measured hardware performance guarantee.
Trial footage is excluded from retained snapshots and diagnostic media capture.

### Camera video format

Cameras send Home Assistant their own video, in whatever format they use. Avoiding
the gateway's H.264 conversion saves up to two seconds each time a view opens and
takes load off small hosts. A device that cannot play a camera's format shows no
picture, and there is no automatic fallback. Then enable **H.264 compatibility
mode (slower)** in **Settings → Devices & services → Eufy Mega Security →
Configure**, which converts every camera. Saving reloads the integration.
If H.265 conversion input stays queued in the gateway for more than two seconds,
it skips ahead at the next keyframe. This threshold applies to gateway input
queues. Home Assistant's playback pipeline adds its own delay. A host that keeps
skipping can enable the experimental low-CPU H.265 conversion. H.264 snapshot
delivery retains its existing path, including streams without recurring keyframes.
Installations set up before this option keep the video they had: compatibility
mode is on unless they had enabled **Try native camera video**, so native video
stays opt-in for them.

Receive-only audio on HomeBase 2 is reporter-confirmed on v0.1.270 for one T8210/type 7 doorbell and three T8140-Z/type 14 cameras through T8010/type 0. The [optional audio guide](docs/HB2_LIVE_AUDIO.md) applies. This confirms listening on those pairings, while intermittent slow video starts remain unresolved in [#854](https://github.com/mscodemonkey/eufy-mega-security/issues/854). It does not add microphone talkback.

Each camera that delivers live audio has a **Live audio** switch, off by default. A direct S220 receive-audio view waits up to 12 seconds for its first AAC before choosing video-only output. It starts sooner when audio arrives, keeps the existing startup memory limit, and never opens another camera session. A camera with its microphone muted can therefore take longer to start when Live audio is enabled. If valid audio arrives later on a direct S220 native view, one unrecorded, marked viewer can reconnect during the existing ten-second source grace. It rejoins the same camera source. Recording-protected and preloaded views, other models and shorter configured grace periods are excluded. Each marked view gets at most one handover on that source. Actual S220 playback after this handover remains unconfirmed. The `camera_live_audio_startup` log after closing a compatible view reports timing and whether audio was selected, without recording media or device identifiers.
Off, its views carry video only and open fastest. On, they carry the camera's
sound as well, in one MPEG-TS stream with the video left as it is; in a browser
the view then opens a little later while Home Assistant prepares its HLS output. The switch is a Home Assistant choice and changes nothing on the camera.
It applies the next time a view opens.
Gateway cameras use Home Assistant's HLS pipeline so reconnects receive renewed access credentials. The built-in go2rtc WebRTC path retains an expiring producer URL, so it is not offered for these cameras. Native video and the Live audio choice still apply to HLS.

**Faster native startup** gives new ordinary native HLS streams a two-second segment target. **Automatic** applies it to eufyCam S4 T8172 and S3 Pro T8162 on HomeBase Professional S1 T9000. Choose **On** to try it with other native cameras or **Off** if playback becomes unstable. Existing explicit on and off choices are kept. Home Assistant must have low-latency HLS enabled. Existing streams, active recordings, preload and other cameras' settings are left to Home Assistant. Camera connection and keyframe timing can still limit startup.

One reporter's installation confirmed native H.265 playback in the Home Assistant iOS app and desktop browsers on v0.1.192. The reported time from stream request to first HLS part was about 7 to 10 seconds, which does not measure end-to-end rendering latency. The report does not establish which transport a physical client selected. Two cameras still produce no source video and are tracked separately. Client support varies.

Native mode is video only, including for cameras that support audio. HLS and
`get_stream_url` use the same selected source. Synthetic H.264 and H.265 video
decoded through go2rtc and HA's pinned PyAV version, but H.265 playback still
depends on the browser and hardware decoder. There is no automatic fallback.
Turn the option off to restore compatible video and audio.

NVR connections also send their answer after an initial UDP candidate and a
short gathering grace, while remaining candidates continue to arrive. Late
relay selection and cancellation are covered by local connection tests. Startup
timings are recorded without connection identities. Real NVR latency and its
acceptance of late candidates still need hardware confirmation.

`camera_viewer_start_timings` separates source arrival, source random-access video, conversion start, first converted output and the first random-access group queued to each HTTP viewer. It is emitted when that group is queued, or when the viewer/source attempt ends without one. Headers alone do not count as a ready picture. Warm source/viewer flags identify milestones observed before the request, and each converter retry replaces its own timings. These are gateway observations. They do not measure network receipt, Home Assistant HLS packaging, decoding or the displayed picture.

### Optional shorter Home Assistant live-view idle timeout

In **Settings → Devices & services → Eufy Mega Security → Configure**, enable
**Try a 60-second HLS idle timeout** to test earlier release of unused HA live
views. This option is off by default and saving reloads the integration. Turn
camera **Preload stream** off for this test. Active HLS requests keep the viewer
output alive. Closing all viewers should let it expire after about 60 seconds
plus any in-flight requests and worker cleanup, instead of HA's usual five
minutes. Other HLS clients, including casts, can still keep it active.

The option starts its 60-second startup deadline before the first video segment,
so a failed initial session can expire instead of retrying indefinitely. A new
playback request can start another session. This does not fix an HTTP 463 failure
or restore a missing picture.

The option applies to this integration's HA live views. Recordings and explicitly
requested timeouts retain their own behaviour, and gateway URLs or Eufy app
sessions are separate. If a slow camera fails to start or active
playback suffers, disable the option to restore HA defaults. Shorter camera
wake time and battery savings remain unconfirmed until tested on the affected
hardware. Report whether playback stays healthy while open and whether
reconnections stop sooner after all viewers close.

The T85V0/type203 backup AA battery has a separate read-only sensor when its
inventory reports that measurement. Missing, invalid and unavailable values
stay unknown. The primary battery is never used as a substitute, and the sensor
does not poll or operate the lock. Physical percentage accuracy is unconfirmed.

Experimental exact-model NVR controls are documented in [NVR live controls](docs/NVR_LIVE_CONTROLS.md). They remain off by default. That guide lists the T8416 hardware results, and other pairings remain hardware-unconfirmed.
