# Changelog

## 0.1.336

- Report how far the gateway got when opening a guided live preview, including timeouts where startup details are available (#1186).
- Use the same standalone live-view request for cameras reported as `t8422` or `T8422` (#1205).
- Strengthen the cloud recording regression test to verify that every frame decodes at 1280×720 when the source resolution changes (#1206).

## 0.1.335

- Add guided diagnostics for T8E00 pan and tilt on HomeBase S1 (T9000). The report captures whether the EMS account owns both devices and whether a live picture appeared in Home Assistant. Owners who have been asked to test and already have direction buttons can also report whether the camera moved. (#635, #1200)
- Extend HomeBase S1 regression tests to cover configured guard mode reporting from inventory and rejection of a guard-mode write through the gateway API before contacting the HomeBase. (#628, #1201)

## 0.1.334

- Add HomeBase 3 support for the Wall Light Cam S4 (T86C1), including live view, snapshots, person, pet and vehicle alerts, aggregate motion, and controls for camera power, motion detection and night vision. Standalone use and motion-only alerts remain unverified (#1182).
- Add a guided Home Assistant HLS report for the T8160-C on HomeBase 3. It records whether the first picture appears, whether video freezes or disappears afterward, and whether audio continues during the gap (#1181, #1198).

## 0.1.333

- Retry E340 (T8214) event-picture recovery once on an eligible HomeBase connection when the first history page is missing the event record (#626, #1190).
- Add regression tests for T8410 pan and tilt diagnostic requests that are acknowledged, rejected, or time out (#318, #1192).
- Add regression tests for the C35 spotlight state read. It waits through replies that fail the required protection checks, then accepts a later authenticated reply or times out (#547, #1193).
- Keep the first-picture timeout active on standalone T8123 channel 0 until the video decoder is ready, so early delta frames can't leave startup hanging (#811, #1194).

## 0.1.332

- Added regression tests for T8442 first-frame timeout diagnostics when stream startup returns no result, no video, or only frames that need a keyframe (#1178).
- Added regression tests for T8210 doorbell startup diagnostics on HomeBase 1 when the base does not reply or acknowledge the stream-start request (#1180).
- Added a recommended EMS Diagnostics check for the SoloCam E50 on HomeBase 3. The redacted report shows the last motion detection setting EMS received and can include optional observations about playing a recording or changing and restoring the setting in the Eufy app with the same shared account. Physical confirmation is pending (#1185).

## 0.1.331

- Limit guided reports to devices with a diagnostic check (#1173)
- Prioritize useful checks in guided diagnostics (#1174)

## 0.1.330

- Use Home Assistant ingress for guided diagnostics (#1171)

## 0.1.329

- Record HomeBase 3 alarm-volume readback evidence (#1163)
- Add guided read-only device diagnostics (#1167)
- Show device loading failures beside diagnostics controls (#1168)
- Wait for observable video progress in RTC tests (#1169)

## 0.1.328

- Improve event image recovery when the picture header identifies the camera instead of its HomeBase. Reject unrelated identities.
- Allow Home Assistant automations to select custom guard modes regardless of capitalisation when the name is unambiguous.
- Add experimental live listening for the E340 doorbell (T8214) through HomeBase Professional S1 (T9000) with the opt-in live trial. Listening awaits hardware confirmation. Picture quality and two-way talk remain unresolved (#1150).
- Extend experimental directional pan and tilt controls to C210 cameras (T8419) attached to HomeBase 3. Controls are off by default and physical movement remains unconfirmed (#972).

## 0.1.327

- Document reporter-confirmed E340 live video through HomeBase Professional S1 using the opt-in v0.1.321 trial. Poor picture quality, live listening and two-way talk remain unresolved (#1152, #1150).
- Retain C30 battery fields across partial inventory reads (#1153)

## 0.1.326

- Added paging to saved E30 event history on HomeBase Professional S1. The existing action still returns the newest 100 events by default, with optional pages of up to 500 events from today.
- Page responses report whether more events are available in that station response. The existing 2,000-row station limit remains visible.
- E30 paging still needs confirmation on the affected E30 and S1 setup. T8213 saved-event timestamps and recording playback remain separate.

## 0.1.325

- Correct the failure phase reported when a standalone doorbell disconnects after the gateway has answered its live-view offer. This improves diagnosis and does not fix the underlying missing video.

## 0.1.324

- Prevent T8420X live view from using a HomeBase storage association as its camera connection, including when no channel conflict is visible in inventory.
- Hide older T8420X live pictures until their current camera connection can be verified. Event pictures remain available.
- Stop an active view if its connection changes to a storage-only association. Correct T8420X live playback still needs confirmation.

## 0.1.323

- Retain monotonic video-command and output gap timings in stream-close diagnostics, including the commands received during the longest output pause. This helps investigate intermittent live-view gaps without retaining media or changing playback policy.

## 0.1.322

- Add an opt-in trial for event pictures from standalone SoloCam E50 person alerts. Enable Experimental SoloCam E50 event pictures to test it. Owner or administrator access is required. Physical E50 picture delivery remains unconfirmed.

## 0.1.321

- Show Wi-Fi signal strength for cameras when the reported value is available. (#1125)
- Report recording-list page coverage when an E340 event picture cannot be recovered. This adds diagnostics and does not fix the missing pictures. (#626)
- Add an off-by-default live-view trial for E340 T8214 doorbells paired with HomeBase S1 T9000. Playback on this pairing remains unconfirmed. Live audio and talkback remain unavailable. (#1115)
- Compare empty House discovery with the existing Security inventory read without changing camera discovery or bindings. (#1020)
- Add a separate read-only spotlight check for standalone C37 T814X cameras in Diagnostics. The initial-read failure and physical light control remain unresolved. (#1034)

## 0.1.320

- Shorten Home Assistant low-latency HLS startup for compatible, video-only eufyCam 2C streams on HomeBase 2 and 3. (#935)
- Keep hyphenated camera model names such as T8113-Z in Home Assistant playback diagnostics. (#935)

## 0.1.319

- Keep camera stall recovery on schedule when the host clock is corrected. (#888)
- Stop temporary HomeBase video when a doorbell control session finishes. (#630)
- Release the eufyCam 2C spotlight's video lease when its source stops or is replaced.
- Wait for the previous camera source to close before taking a fresh snapshot, within the existing capture deadline. (#1027)

## 0.1.318

- Keep live-view startup active if the first picture arrives before the video settings it needs. (#1039)

## 0.1.317

- Preserve the first camera video header across chunks and recognize valid HEVC opening pictures. (#1039)

## 0.1.316

- Keep the first-picture deadline active when the camera sends only the continuation of a keyframe. (#1039)
- Document confirmed T8502 and T8520 lock state and battery readings, including the observed T8502 update delay. (#1026)

## 0.1.315

- Keep both Home Assistant viewers on one replacement stream when they reopen the same idle NVR camera. (#433)

## 0.1.314

- Keep a cancelled camera connection closed if its socket or a discovery reply arrives late. (#878)
- Prevent a cancelled HomeBase connection from reporting success or restarting its heartbeat after a late reply.
- Install FFmpeg from the signed Ubuntu archive in hosted validation, so an unrelated package feed cannot break release checks.

## 0.1.313

- Keep an acknowledged HomeBase camera start alive until its first decodable picture or the existing deadline. (#1039)
- Preserve manual-address discovery for live camera connections when broadcast fails. (#1069)
- Keep a retained still's bytes paired with their matching revision and station metadata. (#1045)
- Restart a failed snapshot converter once at the next keyframe without interrupting live video. (#1027)
- Save only the JPEG from the requested fresh capture when saving a snapshot in Home Assistant. (#1027)

## 0.1.312

- Document the reporter-confirmed T8203 guest-account doorbell press. (#1024)
- Correct the T8200 compatibility matrix to record confirmed presses, live video and retained event pictures. (#961)

## 0.1.311

- Offer one opt-in retry after a reported wait timeout on the qualified T8210 HomeBase 3 route. (#854, #878)
- Keep a manual HomeBase address lookup running when broadcast fails. (#1069)
- Reject legacy live lookup on RTC-only stations instead of waiting for video on the wrong route. (#1080)
- Keep experimental live audio off unless a client explicitly requests it. (#1067)
- Keep a T8420X still tied to the HomeBase that supplied its stream. (#1045)

## 0.1.310

- Withhold older live stills whose HomeBase route cannot be verified for the attached T8420X. (#1045)
- Show standalone T8203 doorbell presses on a verified guest account when the existing experimental option is enabled. (#1024)
- Document reporter-confirmed S120 discovery and battery readings through HomeBase S1. (#27)

## 0.1.309

- Show the reported AI tracking setting for an opted-in NVR S4 camera without enabling tracking writes. (#433)
- Explain failed read-only checks in Diagnostics without showing an unrelated siren warning. (#344)
- Show reported camera power for the exact T8E00 and S350 on the owning NVR S4. (#310)
- Require a configured gateway API token to read cloud recording history. (#287)
- Ignore ambiguous T8910 inventory timestamps to prevent false motion events. (#250)

## 0.1.308

- Update the support documentation for reporter-confirmed shared-account E50 discovery and read-only observations. (#839)
- Expose Sound notifications from the exact E210 attached to HomeBase 3. (#770, #1067)
- Accept authenticated saved-reply lists that include both preset and custom entries. (#630)
- Show the configured guard mode reported by an opted-in HomeBase Professional S1 without enabling mode changes. (#628)
- Show the reported manual light override on the exact T8426 attached to HomeBase 3. (#481)

## 0.1.307

- Keep a late event picture attached to the right standalone T8200 doorbell press. (#961)
- Apply the optional faster native startup setting to ordinary Home Assistant HLS playback. (#935)
- Show new Home Assistant users where to start and sign in to the Eufy Mega Security gateway. (#899)
- Add opt-in manual light buttons for the exact standalone SoloCam S340 on its owner's account. (#891)
- Add an example dashboard for the NVR Layout camera, layout selector and active camera cells. (#871)

## 0.1.306

- The gateway now gives a clearer, privacy-safe reason when an owner-account event picture request fails. (#1023)
- The standalone S120 can show its reported guard mode in an experimental read-only Home Assistant sensor. (#1014)
- The Floodlight Cam E340 can try manual light on/off through HomeBase 3 using experimental buttons on the owning account. (#997)
- The experimental standalone doorbell video option now includes the exact T8223 C31. Reliable startup and event pictures still need investigation. (#971)
- Corrected Configuration help for experimental features and Eufy sign-in. The option keys are unchanged. (#967)

## 0.1.305

- The T8420X floodlight view now stops when any device in the HomeBase 3 inventory claims the same channel, including models the gateway does not support. (#1045)
- Owners can try microphone talkback on the T8210 doorbell paired with HomeBase 2. Enable the experimental setting before testing audible playback. (#1029)
- A fresh snapshot now reports that the camera feed has ended as soon as it closes, which avoids waiting for the full capture timeout. (#1027)
- The experimental standalone Smart Lock C210 profile shows reported lock state and battery level in Home Assistant. It offers no lock controls. (#1026)
- The experimental standalone T8203 profile adds a Home Assistant doorbell press sensor. It offers press notifications only. (#1024)

## 0.1.304

- Refuse T8420X playback when two cameras claim the same HomeBase 3 channel. Stop open floodlight video if inventory later reveals that conflict.

## 0.1.303

- Keep E340 main-lens playback in eight-bit H.264 compatibility format, including when the input has ten-bit video. Report an allowlisted reason if the crop process exits.
- Cancel a pending motion-detection change if the camera's route changes before the command is sent.
- Report whether two relevant fields are present on standalone-looking S4 inventory rows without logging their contents or changing the stream route.
- Keep a pending handover when Home Assistant reopens an unavailable stream, and time out a stalled link renewal so later reconnects can proceed.
- Keep the capture deadline armed when the first image arrives before the live source confirms startup.

## 0.1.302

- Add an optional, default-off recovery for T8171 cameras on HomeBase 3 whose video stalls before the first decodable picture. The gateway can retire and replace its own connection once on the owning account.
- Keep a pending live-view handover when Home Assistant renews the signed link for the same camera stream.
- Enforce the fresh snapshot deadline while the camera is still connecting, without stopping an overlapping live viewer.

## 0.1.301

- Fix NVR Layout camera viewers reusing an expired URL when they reopen at the same time. Both wait for the current renewal.
- Clarify that the Supervisor HomeBase picture-recovery option includes the authenticated E340 trial as well as qualified T8113-Z cameras.

## 0.1.300

- Fix the E340 main-lens camera returning an error for retained stills. Its crop now has a separate fallback cache and shows a waiting image before the first usable crop.
- Fix overlapping Home Assistant requests for an idle NVR multi-view returning its expired stream URL while a replacement is still being fetched.
- Distinguish unavailable HomeBase event-picture recovery stages in the existing log, including when no matching recording is on the history page. Thumbnail recovery on the affected E340 remains unconfirmed.

## 0.1.299

- Add fullscreen digital zoom to the live view card, with pinch, pan, mouse wheel and keyboard controls. Thanks to Erin A. (@easilo) for the contribution.
- Keep touch zoom reset stable when the browser sends duplicate click events.

## 0.1.298

- Add a no-sound settings check for the standalone Wall Light Cam S100. It requires an owner session, an acknowledged query and a usable parameter reply. The siren trial stays separate and hardware confirmation remains pending.

## 0.1.297

- Add opt-in, receive-only live audio for standalone Indoor Cam E30 T8417/type 105 on direct Wi-Fi, contributed and hardware-tested by @easilo. HomeBase routes and T8417121 remain excluded.

## 0.1.296

- Add a read-only SoloCam E50 motion setting check so shared accounts can report whether they receive the camera's current setting.
- Align the Supervisor app version with the exact published gateway source. Retains the v0.1.295 doorbell, live-view and battery fixes.

## 0.1.295

- Deliver T8213 radar motion alerts through HomeBase 3 and keep fresh snapshots separate.
- Start native HLS sooner for S4 and S3 Pro cameras paired with HomeBase S1.
- Show clearer reasons when a standalone doorbell call cannot connect.
- Refresh standalone T8224 battery readings from matching partial inventory updates.

## 0.1.294

- Add fullscreen viewing to the Eufy live view card while retaining the existing player and camera controls. Support native fullscreen and an in-place fallback, with cancellation, clipping recovery and cleanup when leaving the dashboard. Companion app playback and pan/tilt tested by contributor Erin (@easilo) on Indoor Cam E30 T8417.

## 0.1.293

- Add opt-in camera enable and privacy control for exact standalone Indoor Cam E30 T8417/type 105 on direct Wi-Fi, with fresh state confirmation and protection of active streams. Contributor-tested on firmware 1.2.2.2 with a shared administrator account. HomeBase-attached cameras and T8417121 remain excluded.

## 0.1.292

- Add pan and tilt controls for standalone T8417 Indoor Cam E30 cameras, including while live view is playing. Contributor testing covered all four directions. Other routes and models remain unchanged.
- Clarify SoloCam E50 support and the remaining hardware checks.

## 0.1.291

- Discover SoloCam E50 (T8180, type 315) in Home Assistant with reported battery readings and passive person alerts.
- Keep E50 live video, event images, recordings and motion-only alerts unavailable pending separate support. Hardware confirmation of discovery and alerts is still needed.

## 0.1.290

- Fix compatible live streams failing at startup when the installed FFmpeg rejects an input queue option.
- Keep failed FFmpeg processes observable for a short, finite cleanup window, with optional encrypted failure details in existing raw history.
- Recover locally expired Eufy sign-in through the existing single recovery path and show disconnected health while recovery runs.
- Refresh an idle NVR multi-view stream before reopening after its signed URL expires. Active viewers, recordings and preloads keep their current source.
- The reproduced T8171 compatible-stream startup failure passed candidate first-open and reopen checks. Long-running sign-in recovery and physical NVR reopening still need ordinary-use confirmation.

## 0.1.289

- Let the sign-in code page request a replacement email verification code.
- Add opt-in doorbell participation in NVR multi-view.
- Add NVR layout cameras with an explicit cell map.

## 0.1.288

- Clarify labels in the Home Assistant app options.
- Add default-off directional pan and tilt trials for standalone T8419 C210 cameras. Physical movement remains unconfirmed.
- Add an experimental read-only action for today's saved T8417 event times on HomeBase S1. Home Assistant hardware confirmation remains outstanding.
- Report fixed compatible-stream failure categories without logging raw FFmpeg output. Playback failure remains under investigation.

## 0.1.287

- Fix guest/shared-account discovery when Eufy returns no directly owned devices. The existing per-house lookup now handles that reply while retaining partial-result and failure handling.
- Record the reported T8425 Floodlight Cam E340 live view, snapshots, motion and person results through HomeBase 3.

## 0.1.286

- Correct legacy and V2 event-picture identity selection when the image header names the notified camera. Only the notified camera or station can supply the matching inventory identity. Actual T8224 picture recovery remains unconfirmed.
- Add fixed, privacy-safe cloud transport failure categories to distinguish connection failures during inventory refresh. This diagnoses stale readings without changing polling, retries or account state.
- Preserve binary test-runner output and tolerate bounded delays in synthetic WebRTC peer progress during validation.

## 0.1.285

- Add an optional disabled-by-default native Multi-view camera for owned NVR S4 T8N00 systems, with one stitched call shared by its viewers and an independent S4 cell-lens choice. Thanks to Oliver Nixon (@OliNix) for the implementation and hardware testing (#874). The E340 is excluded from stitched cells, and other firmware remains unconfirmed.
- Correct the standalone T8422 live-start request by omitting an unsupported optional extension. Playback on the reported camera still needs confirmation (#954).
- Add a fixed recovery_stage to failed recording-thumbnail recovery diagnostics, without logging response data. This distinguishes rejection boundaries and does not establish a repair for the reported E340 picture failures (#955).

## 0.1.284

- Allow portrait event-picture recovery for stacked doorbell images, including 640×880, while preserving the original compressed scan. The reported T8214 image still needs hardware confirmation.

## 0.1.283

- Add live video for the T8420X floodlight camera when Eufy inventory identifies it as attached to HomeBase 3. Thanks to @vendacious1 for contributing and testing the change. Event pictures and detection remain open.
- Add a default-off live-view trial for the T8210 doorbell attached to HomeBase S1. Playback on the reported hardware still needs confirmation.
- Allow pan and tilt while live view is active on the supported HomeBase-attached T8410 configuration, behind Experimental model controls.
- Keep a CAPTCHA submission tied to the challenge shown in the gateway Web UI, so a stale submission cannot be applied to a newer challenge.
- Run camera-view diagnostics through Home Assistant's saved gateway connection. The result excludes preview media and account details.
- Update the device diagnostics with additional model and firmware evidence for live-view decisions, including E330 startup through HomeBase.

## 0.1.282

- Add a device decision report to EMS web Diagnostics for all 206 exact model codes in the retained Eufy Android reference library.
- Test available camera views locally and download a JSON report with the result. The report excludes the preview video, device names and serial numbers.

## 0.1.281

- Fix live video startup with receive audio when buffered video prevents Home Assistant from detecting the incoming AAC format. Preserve video order and media timing for H.264 and H.265. Confirmation on the affected cameras is still pending.
- Keep a safe failure category when the saved-connection state-check helper receives a refused read, while discarding response contents and retaining its read-only safeguards.

## 0.1.280

- Add an optional planned live-view handover for actively watched E330 Professional and C31 cameras on HomeBase 3. It starts off and preserves recording, preload and shared-source protection. The generated-feed HA checks passed, while the reported hardware and browser freeze still need confirmation.
- Add read-only C220 (T8506, type 184) reported lock state and battery behind Experimental model controls. This sends no lock commands. Hardware readings remain unconfirmed.
- Add a saved-connection terminal helper for the S340 separate parameter check. The helper does not display the gateway token or change camera settings. Higher delivered resolution and telephoto selection remain unresolved.
- Keep the S340 alarm diagnostic's selected and effective modes separate. Shared-account restrictions remain, and no alarm control is added.
- Retain per-output HA segment and part wait observations with worker counters before and after each wait. This improves timing evidence without changing playback, retries or timeouts.
- Add a structural receive timeline to optional private S330 (T86P2) diagnostics, separating arrival, ordered delivery, sequence gaps, parser recovery and frames. This does not repair the reported corrupted video.
- Record the reporter-confirmed S120 motion result separately from tentative person detection.
- Pinned repository checks, regression tests and hosted checks passed for the included changes. Development Home Assistant fetched real HLS fragments with the new wait observations, and retained gateway and HA image checks passed. Publication and final stable deployment are verified separately.
- The intermittent zero-video starts, active-view pauses, browser freeze, S330 corruption and unconfirmed model-specific controls remain open. Experimental options stay off by default. No account, encryption or camera security settings need changing for this release.

## 0.1.279

- Prefer each device or station record's app connection servers, retaining the existing legacy fallback when the app field is unavailable. The correction has passed current normal local media checks. Separate intermittent startup failures and video pauses remain unresolved.
- Add a manual read-only S340 state check for a quality selector withheld by missing view-mode data, without changing settings or enabling controls.
- Explain failed motion confirmation with fixed response-class counts in the existing timing line, without changing writes, waits or acceptance.
- Actual S340 resolution and telephoto selection remain unconfirmed.

## 0.1.278

- Correct T8214/type-94 doorbell presses that arrive as message 18, notification style 3, with person metadata. The Doorbell sensor now receives the ring while existing person and motion updates are preserved. Duplicate delivery still emits only one ring.
- Keep separate human alerts from generating a ring, and preserve the existing classification for other models, device types and message envelopes. The affected E340's behaviour after installation still needs reporter confirmation.
- The existing intermittent HomeBase 3 startup failures and video pauses remain unresolved.

## 0.1.277

- Enable receive-only live audio for plain T8113/type 8 through HomeBase 2 T8010, using the normal Live audio switch, which starts off. The contributor confirmed audible playback through Home Assistant and Apple Home. Plain T8113 through HomeBase 3 remains excluded.
- Add a T8111/type 1 live-video route through the original T8001/type 0 HomeBase. One contributor setup is reported working. T8002 keeps its existing route. Fresh snapshots, concurrent cameras and sustained viewing remain unconfirmed. This adds no audio or controls.
- Retain content-free Home Assistant segment-wait timings after HLS cleanup to help investigate long startup waits and freezes. Return values, cancellation, segment settings and playback behaviour stay unchanged.
- Add a closed mode-evidence reason to the existing attached S340 quality-admission log. Missing, duplicate and invalid values remain unavailable, with no inferred view mode or quality change.
- Wait for a current H.265 source before starting its converter, rather than seeding a replacement from cached frames after the source has ended.
- The existing intermittent HomeBase 3 startup failures and video pauses remain unresolved. This release does not establish a repair for them.

## 0.1.276

- Accept URL-safe notification data within the existing size limits. S120 motion notification delivery still needs a retest.
- Keep the last media request gap and actual segment settings in Home Assistant's HLS cleanup diagnostics to help investigate freezes and slow starts.
- Answer the device keepalive in the optional live trial for the original standalone T8420. Playback on the affected hardware still needs confirmation.
- Clarify how Live Audio affects the C31's ten-second recording preview. Video, sound and seeking are confirmed on the standalone T817L.
- Temporarily disable the experimental C35 camera switch while a change is pending. The gateway now requires a fresh reading from the same camera and channel before confirming it, even while another camera is connecting.
- Explain why the S340 streaming quality control may be unavailable. On the optional HomeBase 3 trial, use the camera's current single-view or dual-view preference. Actual capture resolution still needs confirmation.
- Recover a familiar name for a HomeBase recording when its person crop has a valid match in the HomeBase roster.
- Document the confirmed 4G LTE Cam S330 discovery, motion and retained snapshots separately from its open live video and event-picture problems.
- Include a privacy-safe failure reason when automatic HomeBase event-picture recovery cannot retrieve the matching thumbnail. Intermittent missed pictures remain under investigation.
- Select the standalone LTE S330's existing event entities through the device catalogue. Diagnostics show whether the profile matched, the route differed or the connection could not be resolved.
- Move inventory normalization and merge rules into a separate module while preserving existing refresh, entity and session behaviour.
- Add worked catalogue-onboarding examples and repeatable synthetic scaling tests for device inventory and shared media sessions.

- Add opt-in status-only support for the C33 T85L0 on the tested US route, including reported lock state, battery, access context and the last keypad lockout time. Lock, unlock and settings writes remain disabled. Thanks to @feedthedogs for the contribution and hardware checks.

## 0.1.275

- Extend the disabled-by-default C35 camera-enabled trial to exact owner-bound HomeBase 3 child routes, requiring a fresh reported baseline and single-write confirmation. Physical camera behaviour remains unconfirmed.
- Retain the last HA HLS output-cleanup observation in existing diagnostics without changing timers or reconnects. The reported dashboard freeze remains unresolved.
- Add content-free notification-body reasons to the existing delivery log, helping distinguish a rejected body from an unrecognised S120 event. This does not fix missing S120 motion notifications.
- Preserve the first exact T8210/HomeBase 3 startup result in stream diagnostics. Returned timeouts remain separate from transport acknowledgements, with no change to starts, retries or deadlines.
- Keep the previously published lookup preference while the separate app-connection change remains held for investigation.
- Record the confirmed E330 light-button result on v0.1.274 and the unresolved standalone S120 motion report in the capability notes.

## 0.1.274

- Keep an ordinary HomeBase camera's existing HA HLS playlist during a reconnect, while preserving NVR handoff and recording/preload ownership. This addresses a reproduced software failure path. The reported browser freeze still needs confirming.
- Let the default-off HomeBase 2 startup-recovery trial use an existing authenticated shared-account live route on the exact T8140-Z/T8210 pairings. Preserve the original deadline, one-recovery limit, audio protection and other-media guards. Hardware recovery remains unconfirmed.
- Accept the E330 experimental light trial's exact matching clear padded receipt instead of discarding it. Nonzero results still fail, and acknowledgements do not invent light state. Existing physical on/off results stand, while the corrected response still needs confirming.
- Add fixed field-shape reasons when an E340 picture notification has no usable recording reference. Keep paths, IDs and timestamps out of logs. This improves diagnosis and does not yet repair missing pictures.
- Reconcile support notes with confirmed HomeBase 2 receive audio and the new standalone S120 motion report.
- Add T8420X live video using the app's `single_no_ext` recipe (sub-command 1000 body without extValue), after both the T8423 encrypted open and the keyless 1350/1003 start were rejected with P2P error -103 (ERROR_INVALID_COMMAND) on real hardware. Hardware playback is still unconfirmed.
- Route a T8420X (numeric type 3) reported as attached to a HomeBase 3 (S380) through the app's attached live-open on the HomeBase's session with the camera's channel (1700 `single_no_ext`, level-two, bare 1004 stop) instead of the standalone P2P open. This activates only once the Eufy inventory names the HomeBase as the camera's station and the camera's numeric type is present and correct, so standalone behaviour is unchanged. Confirmed on real hardware: a bound T8420X behind an S380 produced 51 H.264 frames (`video_codec=h264`, NAL types 7/8/5/1, `media_start_protocols=level2-1700-single-no-ext`, clean `level2-bare-channel` stop).
- Recover a HomeBase parent for a T8420X from the inventory `params` array (param_type 40008 carries the station serial) when the cloud reports it self-parented but physically attached. The fallback applies only to T8420X rows with no explicit non-self `parent_sn`/`station_sn`, ignores a 40008 value equal to the camera's own serial, and only adopts the referenced station when a HomeBase 3 (`T8030`, type 18) with that serial is present in the same inventory. This makes the confirmed S380-attached T8420X playback work with no operator configuration while leaving other cameras' routes untouched.

## 0.1.273

- Add a separate default-off HomeBase 2 startup recovery trial for exact T8140-Z and T8210 cameras through T8010 using the owning account. It permits one earlier replacement of an acknowledged start with no video or audio, preserves the original deadline, and skips other local media and recordings. Hardware recovery is unconfirmed.

## 0.1.272

- Add content-free notification framing fields to the existing heartbeat so an unfinished frame can be distinguished from an idle connection. This changes diagnostics only and does not establish a notification-delivery fix.

## 0.1.271

- Add a fixed, privacy-safe reason to unavailable event-picture key diagnostics, so a normal failure can distinguish account admission from missing, ambiguous or protected metadata. This does not change key access or establish a picture-delivery fix.
- Record reporter-confirmed receive audio for one T8210 doorbell and three T8140-Z cameras through HomeBase 2 on v0.1.270. Intermittent video startup remains open and microphone talkback is separate.
- Clarify that supervised reversible C35 tests can use existing equipment, with the Eufy app available for restoration.

## 0.1.270

- Require explicit entity opt-in for new experimental HomeBase volume and attached SoloCam E30 controls, preserving existing user choices.
- Keep ordinary C31 HLS streams on short startup segments. The separate iPhone startup delay remains unconfirmed.
- Keep dashboard recovery alive while Home Assistant waits to reopen a closed stream.
- Add optional receive-only live audio for T8210 and T8140-Z cameras on HomeBase 2, with audio and its entity disabled by default. Audible playback still needs confirming.
- Add an optional E340 main-lens camera and retained snapshot for the reviewed combined-picture layout. The original combined view remains available.
- Give each supported S4 NVR lens pane its own native video call, preserving the other active views during cleanup.
- Add guarded local HomeBase 3 SoloCam E30 setting trials, with fresh reported baselines and account checks before a change.
- Add optional HomeBase 3 saved-playback trials for the reviewed 2C and T8210 routes. The tested 2C result does not confirm every camera or doorbell.
- Admit HomeBase 2 prompt and alarm volume trials independently when their own current readings are available.
- Show count-only notification receive progress before event filtering. This is diagnostic information, not a confirmed notification-delivery repair.
- Correct S3 Pro and E210 compatibility notes to distinguish confirmed results from unconfirmed audio and controls.

## 0.1.269

- Add an opt-in HomeBase 2 2C sensitivity trial with exact model and owner checks, fresh state confirmation and a disabled-by-default HA entity. Physical changes and restoration remain unconfirmed.
- Add an opt-in ten-second continuous-recording preview for the exact standalone C31 route, locally verified with video, audio and seeking. Other C31 gaps and reporter hardware remain separate.
- Use the alarm volume reported in HomeBase inventory and allow the read-only state check without enabling experimental controls. Missing values remain unknown.
- Recover event pictures using the negotiated session-key reply form, while preserving exact event ownership and authentication.
- Expose reported T8900 connection health, low-battery warnings and accessory firmware without inventing missing readings.
- Reconnect the HA event receiver when its connection stops carrying heartbeats, while keeping healthy connections open.
- Identify the existing owner behind busy light-trial refusals and report content-free clear reply shapes. Light receipt acceptance, write counts and hardware confirmation remain unchanged.
- Record confirmed T8E00 shared-lens playback and independent view closure. Longer playback and other pairings remain unconfirmed.
- Preserve the NVR signing boundary in failure warnings, separating queue, region lookup, request and response-reading failures without changing timeouts or retries.
- Carry received AAC from exact T8113-Z/type-8 2C cameras through HomeBase 2 and 3 using the existing, default-off Live audio switch. Local HA HLS playback was verified on those routes, while other models remain separate.
- Keep reported firmware and sensor/lock parent connections current in existing HA device entries, preserving user overrides and unknown values.
- Keep C31 sound-setting attributes visible with their model-specific ranges, without changing camera settings or detection behaviour.
- Tie each delayed familiar-name result to its original notification with a privacy-safe visit reference. Missing-name recovery itself remains unresolved.
- Refresh experimental E30 lock state after eligible external-change notifications and expose the latest reported event name and method separately from queried lock position. Stale or duplicate events, account identifiers and passcode details remain excluded.
- Keep gateway cameras on HA's renewing HLS playback path instead of a static WebRTC producer URL that expires between reconnects. Native video and Live audio remain available. Actual affected-dashboard recovery still needs confirmation.
- Allow one guarded, same-source late-audio handover for an unrecorded native S220 view, protecting recordings and excluding preload, other models and shorter source grace. The installed HA worker passed generated late-AAC reconnect and recording/preload protection checks. Physical S220 playback remains unconfirmed.
- Record the returned standalone T8200 live, event, physical-ring and thumbnail results, and clarify the S340 quality trial's single-view requirement without asking for account or lens changes.

- Add a default-off experimental 2C spotlight through HomeBase 3. Physical on, retained illumination and off were confirmed on the exact owned route, with original settings restored.
- Add experimental T8171 live quality and its HomeBase motion switch. Owned HA quality changes decoded at the selected dimensions, and motion off/on state was independently confirmed and restored.
- Add a default-off C31 HA viewer talkback trial and correct actual HA ICE field mapping and valid browser format-list admission. Generated speaker audio was physically heard, but the uninterrupted phone video-plus-microphone check remains deferred and unconfirmed.
- Carry clear AAC from exact T8442/type 46 cameras through HomeBase 3 behind a disabled, off Live audio trial. HA output passed on a different owned attached camera. E210 listening remains unconfirmed.
- Offer normal experimental live view for exact T8162/type 26 cameras through HomeBase S1 T9000/type 27 after two reporter-confirmed diagnostic H.265 views. Ordinary HA playback, audio and controls remain unconfirmed.

## 0.1.268

- Add an opt-in E340/HomeBase 3 event-picture recovery trial that preserves the exact alert and existing privacy settings. Physical E340 results remain unconfirmed.
- Add disabled-by-default C35 camera enabled controls for the exact standalone model, with owner checks, fresh state confirmation and active-session protection. Physical monitoring and restoration remain unconfirmed.
- Add an opt-in S340/HomeBase 3 timed manual-light trial with exact child routing, authenticated receipts and cleanup. Physical illumination, timer behaviour and restoration remain unconfirmed.
- Add a private E10 saved-connection generator and one-connection H264 pipe producer for go2rtc. Real consumer reconnect and cleanup are verified with synthetic video. E10 hardware playback and its separate five-minute stop remain unconfirmed.
- Explain missing S340 quality selectors and manual HomeBase lookup failures with privacy-safe admission and destination-submission diagnostics. Measured resolution, telephoto access and routed hardware connectivity remain unconfirmed.
- Separate saved quick-response decoding failures, C35 reply protection and E330 light-receipt stages without relaxing response acceptance or adding control retries.
- Classify pending NVR first-start receipts without changing start requests, retry timing or response admission. The reported T8172/HomeBase S1 first-start failure and earlier signing failures remain unconfirmed.
- Preserve fixed privacy-safe push reconnect reasons without exposing connection data or changing notification registration, saved identity or retry behaviour. The reported zero-delivery failure remains unresolved.

## 0.1.267

- Correct peer-failure and disconnection warning phases after video has started, while retaining negotiation failures before video.
- Record that two ordinary E10 views on v0.1.265 still stopped near five minutes despite retaining the connected peer. The call-lifetime contract remains unresolved and this warning correction does not extend playback or add retries.

## 0.1.266

- Distinguish missing one-page visit records, reference mismatches and unavailable or ambiguous familiar names in the existing late-name recovery failure line.
- Preserve exact visit ownership, the existing three-check schedule, history page limit and active recording/view protections. This improves the next ordinary failure report and does not confirm late-name recovery fixed.

## 0.1.265

- Add the Vehicle detection entity for exact T8442/type 46 cameras through HomeBase 3, matching vehicle events already received by EMS.
- Suppress dummy battery telemetry on mains-powered T8442 cameras and retire only their old battery entity IDs when current capabilities also suppress battery readings.
- Keep T8442 startup reliability, Sound, Stranger and Dog confirmation separate from this entity correction.

## 0.1.264

- Keep connected E10 video after a session-bound signalling hangup while valid pictures continue, with the existing video-stall deadline and viewer cleanup. Five-minute hardware continuation remains unconfirmed.
- Report E10 remote hangups in the active video phase and retain more specific T8442 first-start diagnostics without guessing a wake-up command.
- Add a disabled-by-default live-quality trial for exact SoloCam S340 on HomeBase 3, including a 3K preference. Recording quality and telephoto selection are unchanged, and actual capture dimensions remain unconfirmed.
- Improve saved quick-response list and FamiLock status failure progress. Accept both already-supported authenticated FamiLock reply envelopes and keep the HomeBase reserved through disconnect.
- Avoid automatic first-picture camera wakes for exact T85V0 FamiLock devices. Retained and event pictures plus explicit views remain available. Battery-drain causation is unconfirmed.
- Correct the supported-device record for reporter-confirmed T8442 discovery, person pictures and video, while retaining the intermittent first-start limitation.

## 0.1.263

- Add optional per-HomeBase private IPv4 destinations for routed local networks while retaining existing device authentication. Cross-VLAN hardware operation remains unconfirmed.
- Reduce repeated failed saved-reply list connections and add privacy-safe failure reasons. T8214 reply discovery and playback remain unconfirmed.
- Add the exact T8442 Outdoor Cam E210 HomeBase 3 candidate for camera entities, motion/person/pet events, event pictures and restricted live media. Camera controls and live audio remain unavailable, and hardware behaviour needs confirmation.
- Renew E10 relay permissions before their receive lifetime expires and retain selected-route failure observations. The reported five-minute remote hangup and post-hangup refusal remain unresolved.

## 0.1.262

- Correct incoming Android push receipt acknowledgements. Reliable batches and explicit immediate requests now receive socket-local confirmation, including repeated messages, without publishing duplicate camera events.
- Heartbeats report our received stream position. Reconnect resets connection-local receipt counters and retains the saved identity. Registration payloads, tokens and account settings are unchanged.
- This corrects a demonstrated transport omission. It does not establish the cause of the T8416 shared-account zero-delivery report or confirm notification repair on that account. No arranged detection, extra restart, token reset or account change is requested.
- Retain the v0.1.261 late-name, camera-binding, E10 keepalive and saved-reply changes with their existing hardware limitations.

## 0.1.261

- Add disabled-by-default saved quick-response buttons for reviewed HomeBase 3 doorbell routes. Current saved slots and media occupancy are checked before playback. T8210 playback is locally confirmed, while the reporter's T8214 remains unconfirmed.
- Let late familiar-name recovery read a notification date without assuming one storage-directory name. Full recording, path, camera, station and calendar checks remain required. A matching affected-camera result is still needed.
- Reject a Compatible stream source for a different camera or profile before Home Assistant registers it. The separately reported untouched-viewer camera switch remains under investigation.
- Correct the E10 signalling keepalive to use the general-camera profile, and add counts for local queue acceptance, queue failure and observed service responses. Timing is unchanged and longer real-camera playback remains unconfirmed.
- Correct the device-support notes for confirmed S1 final-retry and extra-viewer results, and keep the separate wrong-camera fault and E10 remote hang-up explicit.

## 0.1.260

- Fix Native-view startup selecting an audio track whose opening audio is discarded before the first picture. Usable later audio can still arrive within the existing wait. S220 first-view reliability still needs its physical retest.
- Retire a bound RTC call when the remote camera hangs up, including messages without an object body. Keep session, station and channel checks and report the fixed `signalling_hangup` reason. The E10 five-minute closure remains unresolved.
- Add value-free recording-reference format details for late familiar-name recovery and temporary source-ownership diagnostics for extra live viewers. These identify the remaining failures without relaxing admission or sharing guards.
- Preserve exact C31 session ownership in the existing optional encrypted history so startup frames the live parser did not reach can be replayed privately. This does not recover old missing keys or fix the observed intermittent C31 video gap.

## 0.1.259

- Identify which E10 signalling message was rejected, using fixed reasons without logging its contents or changing accepted messages. The reported closure near five minutes remains unresolved.
- Record the later E10 long-view failure and retire the obsolete two-minute retest request. Ordinary future failures need only the complete failure line.

## 0.1.258

- Add a disabled-by-default live-video trial for the original standalone T8420 floodlight. It requires the exact model and a fresh empty-key response, preserves authenticated access and existing encrypted routes, and stops the trial call when the viewer closes. Hardware playback remains unconfirmed.
- Let an opted-in T8N00 live view reuse a listening mode-watcher connection, avoiding a hang-up immediately before the new call. Thanks to Oliver Nixon (@OliNix) for the fix and exact hardware comparison. Other firmware and Compatible-view confirmation remain separate.
- Record reporter-confirmed E10 playback beyond two minutes and standalone C37 tracking on/off with restoration. Keep the remaining picture, night-colour, movement and spotlight limitations explicit.

## 0.1.257

- Log retired experimental manual-light failures through normal Home Assistant controls.
- Clarify implemented E10 snapshots and attached S120 light trials without claiming hardware confirmation.

## 0.1.256

- Let normal standalone E10 live views continue while video keeps arriving, retaining viewer cleanup and the video-stall timeout.
- Show which request failed when checking an older saved notification token, without exposing credentials or response contents.
- Remove unsupported package-detection sensors from the exact attached S120 profile while preserving existing entity identities and user choices.
- Distinguish missing and unsupported visit-reference fields when late familiar-name recovery cannot start. Exact visit matching remains required.

## 0.1.255

- Recheck older saved notification tokens on startup and cancel unfinished fresh notification setup when the receiver stops, with finite request and response limits.
- Keep standalone indoor-camera detection entities limited to their supported profile and confirm motion-setting changes sooner when a reply is missing.
- Confirm C37 tracking against fresh state after a lost reply, without sending the change again.
- Add disabled-by-default Experimental manual-light buttons for the exact L40, E330 and existing S120 trial routes. Physical light behaviour remains unconfirmed.
- Connect the reporter-confirmed E10 video receiver to the normal HA camera view behind the existing experimental option. Normal HA playback and close/reopen still need confirmation.
- Let the final S1 HA retry wait briefly for the previous viewer to close without stopping an active viewer, lease or recording.
- Distinguish unexpected protection from failed authentication in the C35 state-only result and preserve those reasons in its saved-connection helper. This does not repair spotlight control.
- Align support notes with confirmed doorbell reopening, E10 clip playback and the still-intermittent S220 first audio.

## 0.1.254

- Shared E21 accounts can use the existing experimental video and live audio route. Preference controls and writes still require the owner account.
- Home Assistant retries can wait for an unused previous HomeBase call to disconnect, while active viewers and recordings stay protected.
- Closing a waiting standalone doorbell view cancels its unfinished startup. Failures are reported once with clearer call progress.
- The manual FamiLock status check accepts the existing shared account without enabling lock operations.
- Late familiar-name checks keep their original visit timing and explain skipped recovery.
- The manual E10 private-video test includes a restricted video-only H.264 receiver. Normal E10 HA video, event pictures and controls remain unavailable, and hardware playback is unconfirmed.
- Add attached T8600 startup regressions for acknowledged first starts and the original media deadline.

## 0.1.253

- Improve the optional E10 connection check with specific, privacy-safe failure reasons for rejected media offers. Video support remains unconfirmed.

## 0.1.252

- Recover camera discovery after qualified cloud inventory failures with same-account fallbacks and paced retries, including valid empty-house responses.
- Protect active Home Assistant NVR views using actual video requests, replace expired views on reopening, and retire the background NVR mode observer before foreground calls. Physical S1 and NVR timing still need reporter confirmation.
- Add motion-control phase timings, distinguish local state-check admission from cloud refusals, and offer a separate read-only T8910 device-list motion-time comparison.
- Try an app-derived protected request for the separate C35 spotlight state check. Light operation and a C35 reply remain unconfirmed.
- Distinguish S120 light-test send, receipt and cleanup failures without changing the command or adding retries.
- Correct diagnostic helper downloads and Python setup, and identify the saved capture file without exposing its private path. E10 video, missing pictures and the remaining model controls are not confirmed fixed.

## 0.1.251

- Bound slow H.265 conversion queues and reduce snapshot decoding work. Normal views retain their size and cadence, with a separate default-off lower-CPU conversion profile. Final Green playback still needs reporter confirmation.
- Improve NVR shutdown, signalling keep-alive and bounded call startup retries without extending the existing deadline. The observer interaction and affected hardware confirmation remain open.
- Add disabled-by-default Fixed and Movable 720p camera panes for the exact experimental T8E00/T8N00 Both source. They share one video-only connection and do not provide independent 1080p streams or simultaneous different NVR cameras.
- Allow the direct S220 receive-audio route more time to discover AAC on the first view, with a finite startup window. Live audio remains off by default and the first-view hardware result remains unconfirmed.
- Correct the C31 recording-index request and add a bounded historical helper, distinguish native state-read failures, add a non-actuating C35 spotlight read, and repair C37 Diagnostics control-list admission. These changes do not establish recording playback or physical control success.
- Add separate default-off exact-visit familiar-name recovery for T8210 through HomeBase 3. It performs finite metadata reads and can enrich the existing visit without another detection or ring. Automatic hardware recovery remains unconfirmed.
- Distinguish rejected E10 offer shapes and standalone doorbell startup boundaries using fixed failure reasons without private signalling. Normal E10 video and the returned doorbell failure remain unresolved.
- Add a saved-connection S220 cached-settings availability check that opens no camera connection and changes no setting. Drain already-sent video before the real-peer heartbeat fixture checks that heartbeats do not renew its timer.

## 0.1.250

- Add an experimental live-quality selector for exact standalone S220 T8134 cameras through the existing owner account. It requires API authentication, a fresh known baseline and readback confirmation, sends once, and stays hidden unless Experimental model controls is enabled. Physical quality changes remain unconfirmed. Recorded-video quality and other controls are separate.
- Reconcile camera support notes with current S1 live-view starts, standalone S4 picture failures and implemented T8425/T8426 experimental controls.

## 0.1.249

- Keep newer device events and confirmed switch results when an older Home Assistant recovery poll finishes late.
- Close a yielding S1 camera view before opening a different camera, while preserving active-view and recording protection. Physical S1 switching remains awaiting reporter confirmation.
- Forward validated clear AAC from exact direct S220 T8134 cameras through the existing Live audio option, off by default. Audible playback remains unconfirmed.
- Add a restricted read-only T8910 cloud motion-time check and saved-connection helper support. This is an availability probe, not a polling motion receiver.
- Run the E10 private video trial through the saved HA connection and distinguish an explicit call timeout from an unexpected signalling response. Normal E10 video and pictures remain unconfirmed.

## 0.1.248

- Improve camera switching without interrupting Home Assistant recordings, and reduce compatible-video startup probing. Each camera keeps its own converter so queued output cannot cross between camera views.
- Add optional, default-off audio for supported NVR-connected cameras and a Both view for the T8E00 dual-lens camera through T8N00. Existing video choices are preserved during migration.
- Add a default-off, owner-only standalone E10 diagnostic clip test. Normal E10 video, pictures and controls remain unavailable pending hardware verification.
- Suppress expected broken-pipe warnings when intentionally stopping media conversion, while preserving normal recording finalization.
- Add exact-socket stream-stage diagnostics to help investigate intermittent S340 pauses. The long-pause and playback-recovery issues remain open.

## 0.1.247

- Keep NVR live views running through recoverable frame gaps and reduce CPU and receive-buffer pressure on small hosts, contributed by Oliver Nixon (@OliNix, #651).
- Settle accepted T8E00 pan requests through NVR S4 without waiting for a reply that the tested camera does not send, contributed by Oliver Nixon (@OliNix, #652). Other routes remain separate.
- Add a bundled Eufy live view dashboard card with the camera's existing controls, contributed by Oliver Nixon (@OliNix, #653), and cancel pending card work when its dashboard view disconnects.
- Confirm Camera enabled changes against fresh HomeBase readings instead of a retained old value (#649). Physical full-script timing remains unconfirmed.
- Identify the qualified doorbell low-power startup refusal in diagnostic captures (#648).
- Clarify Home Assistant diagnostic capture navigation and token-free terminal capture (#658), and distinguish contributor-tested S350 playback from unconfirmed routes.

## 0.1.246

- Add the selected service region to the optional general-camera video test's inventory failure line, helping distinguish service routing from a refusal after sign-in.
- Keep the diagnostic limited to fixed region values without hostnames, account details or response contents. T8422 playback remains unconfirmed, and authentication and retries are unchanged.

## 0.1.245

- Prevent an old HomeBase motion setting from hiding fresh confirmation after a change. This addresses a reproduced cause of false unconfirmed notifications in #539. Reporter hardware confirmation is still needed.
- Add initial Window Camera E10 T8404 discovery and motion/person detections. Live video and fresh pictures remain unconfirmed.
- Add optional, restricted C35 spotlight, standalone S220 sensitivity and T8E00 pan/tilt through HomeBase S1 controls. These candidates are off by default and still need hardware confirmation.
- Improve diagnostics for Eufy video refusals, missing live audio and interrupted doorbell streams without collecting raw response content.

## 0.1.244

- Correct copyable push logs that showed known alphanumeric device models, including T85V0 and T8W11C, as unknown. Unknown inventory strings remain hidden.
- Record confirmed T85V0 snapshots, doorbell presses and event-picture updates through HomeBase 3, plus T8E00 PTZ-lens live view through T9000. Sustained video, fixed-lens selection and controls retain their separate evidence limits.

## 0.1.243

- Correct automatic RTC video-service selection for countries whose web and phone service regions differ. Keep explicit region overrides and the existing login unchanged.
- Add the exact T8E00/type 301 through T9000/type 27 pairing to normal Home Assistant video behind the existing default-off NVR option. Playback on this pairing still needs reporter confirmation.
- Record direct S220 fresh snapshots, stable compatible video and video-only clip recording, while keeping event-picture and audio gaps explicit.

## 0.1.242

- Correct experimental S350 controls behind NVR S4: receipt-only pan acknowledgement, 1x/2x/3x zoom, app-matched streaming-quality labels, and AI tracking with fresh readback. Keep exact model, owner and opt-in boundaries.
- Add a consented Home Assistant terminal state check for T8030, T8410 and T8417 that uses the saved integration connection without displaying the gateway token.
- Preserve standalone T8224 RTC signing rejection categories and safe HTTP status diagnostics. This does not establish a web-portal login requirement or fix every service rejection.
- Record two-camera T8134 direct Wi-Fi video, event, battery and enablement results. Keep stale event images, receive audio and optional talkback/settings scope separate.

## 0.1.241

- Preserve supplied visitor names on doorbell press events instead of replacing them with the generic ring label. Automatic recovery when no name reaches the gateway remains open.
- Report refused read-only movement checks separately from connection failures, without moving the camera. Physical confirmation on the reported T8425 setup remains outstanding.
- Send the authenticated NVR hangup before closing a joined live-view call so the NVR can accept the next camera promptly. Oliver Nixon contributed the fix and confirmed 29 consecutive switches on two Indoor Cam S350 cameras after reproducing eight failures before it.
- Give the exact SoloCam S340 T8171 route through HomeBase 3 up to two seconds to finish repairing late video packets. Owned-camera checks passed a 90-second view and a fresh 60-second reopen, but the separate intermittent pause remains under normal-use observation.
- Document Home Assistant Marketplace installation and updates alongside the existing HACS path. A normal Marketplace UI install and HACS migration still need isolated confirmation.

## 0.1.240

- Experimental NVR S4 live video can now open for attached Indoor Cam S350 and Video Doorbell E340 cameras. The existing camera identity is retained, and the route remains off by default behind Experimental NVR live.
- The route passed the full hosted validation suite and real-device read-only stream checks. One first-open E340 stall was observed during contributor testing, so longer-term hardware behaviour is still being watched rather than claimed as confirmed.

## 0.1.239

- Stop the exact T8210/type 7 doorbell through HomeBase 3 channel 4 with the independently authenticated direct command used by the current Eufy app. Other models, types, stations and child channels retain their existing stop path. An owned-device 60-second open and fresh 60-second reopen passed with maximum media gaps of 1.5 and 0.3 seconds. The longer-term intermittent pause remains unconfirmed outside these observed sessions.

## 0.1.238

- Keep the exact T8210/type 7 doorbell through HomeBase 3 alive with the station heartbeat used by the current Eufy app. Three consecutive development sessions, including two 90-second windows, stayed below a 0.8-second media gap. The longer-term intermittent pause remains unconfirmed outside these observed sessions.
- Keep the S340's video and audio on one playback clock through Home Assistant. The retained resolution-change failure now passes end to end, and owned-camera first-open and reopen checks produced decoded video without extending the existing source limits.
- Add a default-off six-second smooth live-view buffer for the exact S340/type 88 through HomeBase 3 channel 1. It retains the original recording and snapshot sources. Hardware playback and audio synchronisation remain unconfirmed.
- Do not close an S340 stream for a frame gap that has already been repaired, and cancel obsolete alert-picture downloads when a newer visit owns another supported camera route. The separate intermittent cloud-picture failure remains unresolved.
- Keep an immediate NVR live-view retry separate from the failed source while it closes, and give the existing experimental S1 route its twenty-second first-picture budget without repeating the start command. The reported S1 benefit remains physically unconfirmed.
- Use the current Security portal identity headers for the default-off general RTC inventory read. HTTP 463 and T8420X playback still need a reporter check.
- Record the reporter-confirmed T8400 setup on the current release in the device catalogue without broadening its existing runtime support.

## Unreleased

- Keep an immediate NVR live-view retry separate from a failed startup while the old connection finishes closing. Concurrent retry viewers share one replacement, and stop, shutdown and changed ownership still cancel it.
- Give the existing experimental S1 (T8172/type 89) HomeBase 3 route its twenty-second first-picture budget when start confirmation is missing. A checked picture must arrive before the deadline, and no start command is repeated. Other models, diagnostics and lens selection retain their existing behaviour. Hardware benefit on the reported S1 remains unconfirmed.
- Add a default-off six-second smooth live-view buffer for the exact S340/type 88 through HomeBase 3 channel 1. It uses the camera frame clock and checked audio sample clock, retains original media, and keeps snapshots and recordings on their existing source. Both relative clocks start after the existing bounded audio wait, preventing an opening video burst from hiding AAC from Home Assistant. Muted sources retain video-only fallback. Hardware playback and audio synchronisation remain unconfirmed.
- Use the current portal's Security web identity and country headers for camera-list reads in the default-off general RTC trial. Keep the admitted session and existing no-login, no-key-exchange and no-retry limits. This corrects the request profile, but HTTP 463 and T8420X playback still need a reporter check.

## 0.1.237

- Correct the SoloCam S340 (T8171/type 88) live-view start and stop through HomeBase 3 on channel 1 using the current native-app profile. The correction addresses the observed blank first view and stays limited to this identity and topology.
- Preserve T8171 video frames while the observed late packets are repaired. Its video channel now waits up to one second before discarding an incomplete frame. Other routes and control channels retain their existing wait, with the same packet, memory, startup and session limits. The retained failed interval replays with zero gaps and zero parser resynchronisations.
- Retain preset-control ownership until its connection finishes disconnecting, including failed queries. A queued live view can no longer overtake that disconnect. Thanks to Heath Bexley (@heath-bexley) for the connection cleanup and packet-repair corrections in #590 and #592.
- Actual development checks passed for Home Assistant opens and reopens on both affected cameras, all six 60-second source windows with decoded video, and Home Assistant image delivery. The separate rare HomeBase 2 recovery conditions in #465 remain physically unconfirmed.

## 0.1.236

- Use the app-compatible attached live-view selector for HomeBase cameras. The previous selector could start video that later stopped. Encrypted-session regression coverage checks the outgoing request on both HomeBase generations. Thanks to Heath Bexley (@heath-bexley) for the correction in #585.
- Admit Indoor Cam C220 v3 (T8419N, type 10011) through the existing camera handler. Forlorned_Fable (@ilxfauno-dev) contributed the mapping and confirmed moving video on their hardware. Other features still need separate confirmation.
- Explain which optional general-portal inventory read failed without logging response bodies or account details. Thanks to Heath Bexley (@heath-bexley) for #586. This diagnostic does not establish T8420X playback support.
- Local development checks passed for all six home-camera source windows and Home Assistant live opens and reopens on the two affected cameras. Rare HomeBase 2 startup recovery and reporter-specific failures remain under investigation.

## 0.1.235

- Repair lost HomeBase setup-query delivery for attached camera live view. Retransmissions keep the original packet and sequence, stop on a matching receipt or response, expire after three seconds, and retain the existing first-frame deadline. This addresses a retained T8210 Home Assistant open that never reached media startup.
- Preserve the existing doorbell press sensor when the S4 doorbell uses experimental HomeBase Professional S1 video. Selecting that route previously withdrew the doorbell capability and Home Assistant removed the sensor. Thanks to Heath Bexley (@heath-bexley) for the correction and @jaimmor for reporting it.
- This corrects sensor exposure. Doorbell-event delivery on that setup and separately reported video interruptions remain unconfirmed. Experimental video and controls remain off by default.

## 0.1.234

- Keep acknowledged attached-camera starts alive until the existing first-picture deadline, avoiding a premature restart while a camera wakes (#578).
- Answer valid heartbeat requests from the connected camera or HomeBase so live connections are maintained in both directions (#576).
- Prevent automatic preset discovery from cancelling a live view that is still opening. Live starts also wait for an earlier preset or pan operation to retire its control connection. Thanks to Heath Bexley (@heath-bexley) for this fix (#580).

## 0.1.233

- Keep an acknowledged T8171 start through T8030 channel one alive until the existing first-frame deadline instead of restarting it at the five-second heartbeat.
- Preserve delivery repair for unacknowledged starts, the original first-frame timeout, normal stall recovery after real video, and neighbouring model, station and channel behaviour.
- The owned-camera candidate passed two 40-second T8171 views, including one that needed 9.3 seconds to start, plus 40-second T8210 and T8113-Z checks.
- Longer-term intermittent reliability remains under investigation in #570.

## 0.1.232

- Explain whether the manual T8425 direction test stopped before sending movement or failed after the gateway admitted it.
- Show only closed admission reasons and keep private device, account, connection and server details out of the helper output.
- Ask for `model_control_trial_failed` only when the movement request reached the gateway.
- Physical T8425 movement and stopping remain unconfirmed.

## 0.1.231

- Share pending live-source startup across concurrent viewers so every requester sees a failure and can retry.
- Wait for normal and silent-source retirement before admitting replacement viewers, and await outstanding provider cleanup during gateway shutdown.
- Preserve private-recording isolation through late startup and include retirement waits in viewer timing.
- Thanks to Heath Bexley (@heath-bexley) for the source and viewer lifecycle corrections in #569.
- Intermittent T8030 playback interruptions remain under investigation in #570. The lifecycle correction does not establish a hardware fix for those interruptions.

## 0.1.230

- Cancel obsolete event-picture cloud reads for the qualified HomeBase 3 camera route even when experimental thumbnail recovery is disabled. A newer accepted visit no longer waits behind the old download. Recovery itself still requires its opt-in setting.
- Keep usable NVR video running when the startup confirmation is missing. Checked picture output from the current session can satisfy the existing start deadline. Empty or parameter-only streams still time out, while explicit rejections, cancellation and stale ownership still fail.
- Remove the fixed one-second NVR connection-gathering pause after the first usable candidate. Continue gathering and forwarding later candidates.
- Keep NVR negotiation available to later candidates from either peer after a failed first route. The existing session deadline and cancellation still limit the attempt, and completed failed negotiations are rejected.
- Expand regression coverage for recovery-disabled picture cancellation, late picture replies, delayed relay candidates, failed direct checks, remote gathering completion, missing startup confirmations, cancellation and stop acknowledgements.
- Credit Heath Bexley (@heath-bexley) for these changes. The affected T8172 first view, dual-lens behaviour and actual NVR startup improvement remain unconfirmed on reporter hardware. The original intermittent cloud-picture failure remains unresolved.

## 0.1.229

- Add the first observed closure cause and whether a source ever attached to the existing viewer_client_stopped summary. Failed starts, provider stops, source endings, conversion failures and consumer/transport closures can now be distinguished without private error text or URLs. This diagnostic does not yet establish the cause of a reporter's blank first HA view.
- Preserve media timing, retries, viewer profiles and source ownership. Focused zero-byte, warm-source, conversion and codec-change tests plus full repository and local HA checks passed.

## 0.1.228

- Cancel an obsolete cloud picture download and its retry delay when a newer accepted visit owns the image. This prevents the old read holding up the next request in the optional HomeBase 3 recovery experiment. It does not fix the intermittent cloud 404 failure.
- Keep the S120 manual-light trial's shared HomeBase reserved until session disconnect finishes, preventing overlapping camera operations during cleanup. The existing owner-account requirement remains.
- Add an authenticated, opt-in manual direction test for exact standalone T8425/type 47 on channel zero. It checks fresh owner and route information, sends once without retry, and reports acknowledgement separately from physical movement. Normal HA pan controls, other models and attached routes are excluded. Movement and stopping are unconfirmed. Observe the camera and restore the original view in Eufy after testing.
- Full repository checks, focused regressions, local Home Assistant health and camera-image checks passed. Software validation does not establish reporter hardware success.

## 0.1.227

- Prevent a cloud-picture download from a previous gateway session delaying pictures after that session restarts. New picture requests can start immediately, while late responses from the retired session are discarded. This does not resolve Eufy's separate cloud HTTP 404 picture failures.

## 0.1.226

- Let Home Assistant scripts continue after motion and camera-enable requests are accepted, with pending state, background confirmation and visible failures. Remove an unrelated charging-history lookup from setting confirmation.
- Add default-off S1 Home Assistant live-view trials for exact T8172, T8140, T8113-V and T8215 cameras, and a fixed-view NVR trial for exact T8P10 cameras. Hardware playback remains unconfirmed.
- Add default-off standalone C37 movement, tracking, saved-position and spotlight controls, with fresh-state checks, explicit failures and original queued connection ownership.
- Correct general RTC inventory admission and retain NVR mode observations across repeated readings and overlapping connections.
- Add encrypted opt-in rolling raw history for private diagnostics, plus manual exact-recording name and thumbnail checks. Add an exact T8113-Z through HomeBase 3 missing-picture recovery experiment, disabled by default. Other picture failures and automatic missing-name recovery remain unresolved.
- Explain read-only lock status admission failures without exposing private device details.

## 0.1.225

- Add an optional, read-only NVR mode watcher so Home Assistant can receive mode changes without an open live view. It is off by default, starts with unknown effective mode and still needs NVR hardware confirmation. This does not enable arming controls.
- Preserve a recognized person's name when it arrives in a repeated notification for the same visit, without firing another alert or applying it to a newer visit. This does not recover notifications that never reach the gateway.
- Add viewer startup timings that separate source video, conversion and the video queued to each HTTP viewer. Headers alone do not count as ready video. Home Assistant display time remains a separate measurement.

## 0.1.224

- Preserve capture-local source attempts and separate header, acknowledgement and output counters in private diagnostics so a failed first-frame start can be tied to the source that actually stopped.
- Correct the standalone C31 continuous-recording index test to use the command observed in the official app. This confirms index retrieval only and does not add continuous-recording playback.

## 0.1.223

- Capture terminal event-picture HTTP failures in the opt-in private diagnostic session, with bounded receipts and session-specific references for comparing the same event in the Eufy app.
- Preserve existing image samples and download behaviour. This adds the evidence needed to investigate missing pictures and does not claim to fix intermittent HTTP 404 responses.

## 0.1.222

- Preserve the original dimensions and JPEG headers of supported encrypted V2 event pictures instead of reconstructing them. Existing picture recovery remains available when decryption cannot be used.

## 0.1.221

- Keep normal NVR live views running when Eufy's signalling socket closes after valid video has started, while retaining fail-closed setup and finite diagnostic sessions.
- Prevent duplicate Eufy verification-code submissions while the first accepted code is still completing startup.

## 0.1.220

- Keep normal opt-in NVR live views open while the viewer remains attached and picture-bearing video continues, instead of forcing a reconnect at two minutes.
- Retire an NVR live source after 45 seconds without picture-bearing output. Heartbeats and parameter sets cannot keep a stalled source alive. Startup, first-frame, stop, diagnostic and security-trial timeouts remain finite.
- Preserve the required remaining video-progress budget before sending existing opt-in live controls. Physical confirmation of the longer NVR view remains outstanding.

## 0.1.219

- Match the account-specific password format required by Eufy before signing in, including verification and CAPTCHA submissions. Failed format checks stop without trying another password format.
- Recover once when Eufy explicitly rejects the running gateway's session during an inventory refresh. Show any required verification or CAPTCHA prompt without requiring an app restart.
- Preserve the gateway device identity during session renewal and stop automatic retries when recovery fails. Unrelated HTTP 401 responses retain the saved session and report a privacy-safe response category and code.

- Account-specific sign-in and session-recovery behaviour still need confirmation on affected accounts. This release does not address NVR live-view session rollover or missing event pictures.

## 0.1.218

- Retire the headerless event-picture experiment. Pictures use normal authenticated requests even when the old setting remains enabled, and the retired setting is identified as ignored.
- Explain read-only FamiLock status refusals with specific, privacy-safe reasons in Diagnostics and logs. Existing ownership and connection checks remain enforced, with no lock operation enabled.
- Intermittent event-picture 404 failures remain unresolved. Physical T85V0 status behaviour still needs confirmation.

## 0.1.217

- Correct notification registration to match the current Eufy app, including both token fields, and remove the unrelated app-review check that could leave delivery marked degraded.
- Keep successful registration separate from confirmed event delivery. Notification delivery on the affected shared account still needs confirmation.

## 0.1.216

- Fix E21 live-view readiness by requesting its camera transport key with the correct care-device category.

## 0.1.215

- Preserve fragmented HomeBase state responses when UDP packets arrive out of order or are repeated, using the existing bounded receive window.
- Recover response alignment after a missing fragment so a later complete response can still be read.
- Add privacy-safe HomeBase failure counters for request delivery, response sequencing and assembly progress.

## 0.1.214

- Recover the verified T8113-Z/HomeBase 2 channel-zero startup when the authenticated peer ignores a live-start request, acknowledges it without an application response, or stalls after a short video bootstrap. Replace only the owned peer, at most twice, within the original startup deadline.
- Serialize classic HomeBase state refreshes with pending camera startup so background reads cannot open a competing session during live-view setup.
- Keep HomeBase 2 motion handoffs exclusive with station refreshes, and cancel pending child starts before an interrupting station operation proceeds.
- Drain the HomeBase state reader's final disconnect before releasing its UDP socket and station ownership, with immediate logical cancellation and a finite cleanup deadline.
- Add real UDP and provider lifecycle regressions for disconnect delivery, cancellation, late callbacks and refresh/media handoff. Intermittent hardware startup remains tracked separately in #465 until the required physical behaviour is confirmed.

## 0.1.213

- Fixed integration startup on Home Assistant 2026.11 after its camera timeout constant moved.

## 0.1.212

- Add one privacy-safe camera startup timing line that separates key lookup, prior-session cleanup, cipher lookup and transport startup without logging device identifiers or network details.

## 0.1.211

- Let Home Assistant OS users run one admitted experimental movement test through the support utility without exposing the app-generated API token.

## 0.1.210

- Expose the existing Home Assistant doorbell press sensor for exact Video Doorbell S4 T8215/type 97 devices after a reporter confirmed their physical button uses the already-supported event shape. Motion, person and button events are now recorded separately, while live view, snapshots and controls remain unconfirmed.

## 0.1.209

- Repair the exact T8113-Z/T8010 setup query with byte-identical, peer-pinned DATA retransmission until its validated acknowledgement or reply, the existing three-second repair deadline, or session close.
- Add separate safe setup-delivery counters so missing packet receipt stays distinct from a missing application response. The existing live-start repair, encoder-recovery policy and first-frame deadline are unchanged.
- Cover dropped queries, malformed or foreign acknowledgements, duplicate acknowledgements, replies with lost acknowledgements, expiry, close and unchanged neighboring model routes through the real session boundary.
- Hardware startup and handoff remain tracked in #465. Transport acknowledgement does not establish successful live video, and this release does not claim that intermittent hardware fault is resolved.

## 0.1.208

- Add off-by-default motion-detection switches and five-step sensitivity numbers for exact standalone T8425/type 47 and T8426/type 87 on channel zero. The current owner account, a ready route and a unique readable setting are required.
- Read a fresh native baseline, send one absolute command and confirm the result independently. Unknown results withdraw the affected setting. Keep zones, notification types and motion-lighting schedules unchanged.
- Retain exclusive settings ownership until the session disconnect has drained, including failed readback and cancellation cleanup.
- Verify both synthetic models through normal Home Assistant Container switch and number services, restoring the original values. Physical detection and sensitivity behaviour remain unconfirmed. Model aliases and attached routes stay excluded.

## 0.1.207

- Fix PPCS shutdown discarding queued disconnect and attached-camera stop packets. Media and pending operations still retire immediately, while UDP closes after the final send completes, with a finite local cleanup deadline.
- Wait for that cleanup before replacing a live stream or handing a HomeBase 2 peer between live video and motion control. Timed-out controls keep their reservation until their owned disconnect has drained.
- Add real loopback and lifecycle regressions for packet delivery, duplicate close, missing completion, cancellation and both handoff directions. Make the existing short care-monitor timer test deterministic.
- Hardware startup and handoff results are tracked separately in #465. Local send completion does not mean the camera acknowledged the disconnect.

## 0.1.206

- Add a separate, off-by-default faster native HLS startup option. It shortens the segment target only for the first ordinary HLS output of a new native stream, after confirming its settings are isolated from Home Assistant's global configuration. Existing outputs, recordings and preload retain their current setup.
- Verify native H.264 and H.265 HLS through Home Assistant Container 2026.10.4 with generated video. The optional setting reduced first-fragment time from about 7.2 to 3.1 seconds, preserving codec, keyframe access and decoded frame timing. This does not establish browser rendering latency or reporter hardware performance.
- Add an opt-in brightness number for exact standalone T8426/type 87, using the existing owner, fresh baseline, single-write and independent-readback safeguards. Physical brightness behaviour remains unconfirmed, and model aliases and attached routes remain excluded.

## 0.1.205

- Add an opt-in brightness number for exact standalone T8425/type 47 with the current owner account, a fresh baseline, one command and independent readback. Physical brightness behaviour remains unconfirmed.
- Add an opt-in Manual floodlight light entity for exact standalone T8426/type 87. It controls the reported manual override independently of motion lighting, uses its native command format and requires fresh setting readback. Physical behaviour remains unconfirmed, and no automatic-off timer is promised.
- Reduce startup buffering in compatible H.265 conversion by limiting input probing while retaining the initial keyframe. Real FFmpeg tests preserve all frames and confirm output before the input closes. This does not establish a fix for native-view or camera startup delay.

## 0.1.204

- Add an opt-in, read-only T8520, T8520J11 and T8520S cloud-inventory profile for direct devices reporting type 51. Home Assistant exposes reported lock state and battery without lock, unlock or settings controls. Physical behaviour remains unconfirmed.
- Keep cached cloud observations separate from fresh bolt queries and E30 motor authority, including HTTP, event-stream and Home Assistant boundaries.
- Let Eufy authorize the manual reported-parameter diagnostic using the current account token instead of inferring read permission from an inventory administrator identifier. Server refusals remain final, and device-command ownership checks are unchanged.
- Direct compatibility reports to the private diagnostics-sharing guide instead of requesting public diagnostic attachments.

## 0.1.203

- Add a Docker Compose installation for Home Assistant Container, with a persistent gateway session and API token, read-only private options file, health check and manual integration setup guide.
- Identify standalone gateway builds using their packaged release version when Supervisor build arguments are absent.
- Validate the Compose gateway and a fresh Home Assistant Container without Supervisor using simulated cameras. Existing Eufy account and device compatibility requirements still apply.

## 0.1.202

- Add a manual read-only state check for T8410, T8417 and HomeBase 3 missing-state investigations. It requires experimental model controls, explicit consent, a gateway API token and the existing owner account.
- Report only cached candidate field shapes. The check leaves settings and normal Home Assistant state unchanged, masks binary candidates in logs and discards cancelled or changed-device results.
- Hardware usefulness remains unconfirmed. Missing power, privacy, alarm-volume and manual siren-state controls are not declared fixed or enabled by this diagnostic.

## 0.1.201

- Preserve leading and trailing whitespace in configured Eufy passwords instead of changing them before sign-in.
- Clarify login rejection codes 26006 and 10019, and avoid labelling every CAPTCHA submission failure as an incorrect answer. Reporter login recovery remains unconfirmed.
- Passwords are now used exactly as configured. If a saved value only worked because surrounding whitespace was silently removed, correct that value before signing in again. No fallback login with a trimmed password is attempted.
- Retire blocked CAPTCHA and verification forms for the current normal sign-in attempt after error 10019. A previously pending verification prompt can return after a restart, and the separate experimental video sign-in flow is unchanged.

## 0.1.200

- Add a privacy-safe failure stage to experimental model-control trial warnings, so failed T84A1 motion tests can distinguish session setup, the initial read, the write, and confirmation readback without exposing raw errors.

## 0.1.199

- Admit the exact Video Doorbell S4 T8215/type 97 profile for hardware testing and expose its reported battery readings. Discovery and battery reporting are testable, while live view, snapshots, events and controls remain unconfirmed.
- Recognise the exact Video Doorbell Chime 2 T8026/type 600 identity without treating it as a camera or exposing unsupported media and controls.
- Record reporter-confirmed T86P2 motion delivery when notifications are enabled in Away mode. Other declared events and live view remain unconfirmed.

## 0.1.198

- Admit the exact 4G LTE Cam S330 T86P2/type 111 profile for hardware testing, including its declared motion, person, pet, vehicle and sound events for Home Assistant automations.
- Keep model aliases excluded and leave live media behind the existing direct-route checks. Actual event delivery and live view still need reporter confirmation.

## 0.1.197

- Explain why an exact-model experimental control is unavailable when Diagnostics can safely distinguish an unsupported identity, an unready direct route, an owner-account requirement, or a missing connection key.
- Keep account, route, and key details private while preserving the existing opt-in and no-command-on-refusal safeguards.

## 0.1.196

- Admit exact Indoor Cam C220 T8W11C/type 10008 for testing after the reporter supplied its numeric identity, firmware 4.0.9.4 and direct Wi-Fi connection. Retain route and reported-state guards, exclude type 10008 aliases, and leave media, detection and control hardware behaviour unconfirmed.
- Admit exact standalone Floodlight Cam E 2K T8422/type 37 for camera testing. Reporter diagnostics established the missing admission, but firmware, actual media playback, detections and camera-enable hardware behaviour remain unconfirmed. Model aliases remain excluded.
- Limit direct T8420/type 3 detection entities to motion, and direct T8224/type 96 and T8422/type 37 to motion and person. Keep doorbell press handling separate. Remove unsupported pet, vehicle and sound declarations from the two affected catalogue profiles.
- Preserve existing detection entity IDs, names and options while disabling unsupported integration-owned entries, with care-monitor sensor entities unchanged. Automations depending on those unsupported entities stop receiving their states. Preserve user/device disables and migrate profiles that arrive after initial inventory. Supported integration-disabled detection entries may be restored by Home Assistant's normal registry lifecycle.

## 0.1.195

- Add standalone Floodlight Cam E340 T8425 night vision, manual floodlight on/off and siren start/stop controls. Thanks to @cbource for the contribution and physical tests on firmware 1.6.4.6.
- Restrict new T8425 controls to their supported direct camera route and add packet and refusal coverage. HomeBase-attached cameras and model aliases are not covered by these hardware results.
- Record the exact tested scope. Brightness, motion settings, pan/tilt and tracking remain separate requests. Siren timed expiry and state are unconfirmed, and the manual floodlight does not promise independent state or automatic expiry.

## 0.1.194

- Record reporter-confirmed fresh snapshot capture for the standalone C30 on v0.1.191, while retaining the experimental option and unconfirmed physical sleep boundary.
- Record native H.265 playback in the Home Assistant iOS app and desktop browsers on one installation, without claiming a selected transport or low-latency playback.

## 0.1.193

- Add privacy-safe Home Assistant playback observations to integration diagnostics without opening cameras, including when the gateway is unavailable. This supports investigation of restart-related battery drain and does not claim to fix its cause.
- Record confirmed C30 T8224 live-view startup and reopening with the experimental option, and distinguish the new standalone T8425 result from earlier hardware reports. Record the v0.1.188 T8E00-through-T8N00 physical power-test result without expanding normal controls.

## 0.1.192

- NVR live view can send its connection answer while candidate gathering continues, reducing time spent waiting for slow discovery. Late relay candidates remain eligible, pending relay work is cancelled on shutdown, and the camera stop request keeps its established connection until completion. Local connection and relay tests pass. Real NVR startup latency and late-candidate acceptance still need hardware confirmation.
- Add an optional native video profile in the Home Assistant integration. It shares original H.264 or H.265 video without the H.264 compatibility conversion. The option is off by default and video only. HLS and get_stream_url share the selected source, H.265 playback depends on the client, and turning the option off restores compatible video and audio.
- Isolate native and compatible viewers so conversion failures and client disconnects do not terminate the other profile. Native URLs use separate camera-scoped signatures, and startup timing logs contain no connection identities.

## 0.1.191

- Let the existing opt-in standalone C30 doorbell video setting enable normal Home Assistant live view for the exact T8224/type 96 route. Diagnostic playback is reporter-confirmed, while normal-view startup and reopening still need physical confirmation.
- Keep the main Home Assistant camera access token stable across retained-image updates so idle stream workers do not retry an obsolete URL and loop on HTTP 401 responses.

## 0.1.190

- Fixed HomeBase 2 motion changes competing with live video. The gateway pauses media and holds reconnects until it confirms the setting.
- Added limited recovery for lost live-view start packets, preserving the original request and reporting acknowledgement, retry and expiry counts.
- Added a total motion-control deadline and matching Home Assistant timeout. Errors distinguish an unsent change from a result that needs checking before retrying.

## 0.1.189

- Let the opt-in standalone C30 doorbell video test accept the bounded SCTP offer variant already used by Eufy's RTC clients. Normal Home Assistant live view remains disabled until the hardware trial succeeds.

## 0.1.188

- Fix the S100 connection-test handoff and report precise preparation failures without exposing private transport details.
- Add an opt-in, read-only T8170 alarm-state experiment with private results and no arming or siren commands. Hardware behaviour remains unconfirmed.
- Add passive T8417 inventory-field observations to investigate camera enablement and privacy reporting without changing device settings.
- Add a disabled-by-default T8172 event-picture request comparison based on the Android app. Preserve ordinary download behaviour and the last retained picture on failure. Hardware benefit remains unconfirmed.

## 0.1.187

- Add a separate consented Diagnostics action to sign in again for the experimental general camera video test, with visible identity readiness and CAPTCHA or email-code handling.
- Pause gateway activity during preparation, refuse while account work is busy, and require restart after a failed attempt. The action may replace the saved sign-in and never runs automatically.
- Keep video PIN and clip consent separate. Ready confirms a bound video identity, while playable camera video remains hardware-unconfirmed.

## 0.1.186

- Preserve crying/sound entities and add the remaining source-defined E21 care notifications, attributed event pictures and normalized room settings.
- Add default-off direct live video and receive-only audio, plus owner-only preferences confirmed by fresh raw device inventory. No E21 stream starts at boot.
- Keep unsupported privacy, night vision, RTSP writes, presets, talkback and other unverified commands unavailable. Physical E21 behaviour remains unconfirmed.

## 0.1.185

- Explain how the official Eufy app interprets login rejection 26108, while keeping account details private and preserving the existing no-retry behaviour.

## 0.1.184

- Add experimental sensor-only support for the exact Baby Monitor E21 T8354, Mega type 86 in the `eufy_care` category. Home Assistant now creates separate transient crying and sound notification sensors without admitting video, audio, pictures, or controls.
- Treat E21 entities as notification relays only. An off state means no recent push was retained. It does not classify live audio or prove that a child is not crying. These entities are not a safety, medical, or monitoring device and must not be the sole alert for a child.
- Decode the bounded base64 JSON envelope used by Eufy Care notifications while preserving the existing strict identity, freshness, deduplication, and privacy boundaries. Hardware and cloud delivery for this model still need reporter confirmation.

## 0.1.183

- Match the T8223/type 95 C31 night-vision choices to the Eufy app: Off and Auto night vision. This changes wording only, with no change to numeric values or commands. Physical behaviour still awaits reporter confirmation.
- Update both the app and integration to this release. C31 automations using the option infrared must use auto_night_vision instead, and the entity's recorded state uses the new key. The updated integration also understands the old gateway wording. Other camera models keep their existing options.

## 0.1.182

- Accept a validated standalone doorbell video offer when Eufy's call-accepted message arrives immediately afterwards, while retaining the existing one-call ownership and cleanup limits.
- Preserve privacy-safe offer failure reasons so another T8224 test can distinguish an ordering mismatch from an unsupported offer shape without logging signaling data.

- Normal Home Assistant live view remains unavailable for this route. A T8224 reporter still needs to confirm whether the opt-in diagnostic clip plays on real hardware.

## 0.1.181

- Restore the night-vision select for a C31 doorbell reporting T8223/type 95 through a ready HomeBase 2 or HomeBase 3 connection. It offers Off and Infrared only when a known current value is available.
- Require fresh readback after changing that setting, so a cached value cannot confirm an unsuccessful write.

- The exact C31 hardware behaviour and coexistence with live video still need reporter confirmation. This does not enable other doorbell models, standalone C31 controls, or Spotlight mode.

## 0.1.180

- Keep experimental control forms disabled until an available control is loaded for the selected camera, discard stale form results and give Diagnostics its own readable background.
- Stop renewing cached stream credentials with no Home Assistant consumer, and refresh them when an idle camera view is explicitly reopened without restarting a healthy worker.
- Allow queued NVR camera-power inventory checks ten seconds while preserving the trial deadlines, ownership checks and restoration safeguards. Physical behaviour remains unconfirmed.
- Correct stale NVR support documentation to distinguish reported RTC video, restricted experimental paths and unavailable station controls.

## 0.1.179

- Admit the SoloCam E42 T8173/type 98 through the existing camera handler as a hardware-unconfirmed `ready_to_test` model, including attached HomeBase routes.
- Expose camera enablement for attached cameras on their reported child channel when the cloud reports a valid state and the existing HomeBase control route is ready. Standalone controls remain limited to channel zero, and every write still requires fresh readback.

## 0.1.178

- Re-register the Android push token after the Firebase receiver reconnects so event delivery resumes without restarting the gateway.

## 0.1.177

- Retry one rejected native login identity so a transient `4404` response cannot leave every Home Assistant entity unavailable.
- Recognise T8220 and T8222 device type 16 as doorbells, enabling the press entity and delivered ring events through existing routes.

## 0.1.176

- Add a privacy-safe camera-enable diagnostic that reports whether parameter 1035 is missing, normalized, or an unrecognized value shape.
- Include the existing normalized enabled state beside that classification without exposing raw device payloads or widening camera control admission.

## 0.1.175

- Restore the pre-v0.1.174 default login preparation path. The gateway no longer extracts the optional RTC private scalar unless the default-off general video trial is enabled.
- Keep opt-in RTC identity capture separate and verify its scalar, public key and encrypted password remain one matching ephemeral key pair.

## 0.1.174

- Add the default-off `experimental_general_rtc` owner-account video trial in Diagnostics. It requests one consented private H.264 clip without changing normal live view.
- Keep trial authentication passive, use only cached native request identities, and clear optional stored video identity when disabled. The PIN and clip are not persisted.
- Check fresh ownership before and after recording, enforce PIN cooldowns and bounded media cleanup, and document unconfirmed hardware and service compatibility.

## 0.1.173

- Fix NVR live video reopening after a previous stream ends, including overlapping viewer cleanup. The reported remote stream closure still needs investigation.
- Match the official app's login CAPTCHA request. Account-specific sign-in outcomes still need confirmation.
- Clarify how to open the gateway diagnostics page from Home Assistant app settings.

## 0.1.172

- Add default-off normal NVR camera controls for exact T8E00/type301 and T8416/type104 cameras on an explicitly owned T8N00. Home Assistant offers model-specific view, night-vision and live-quality choices, plus single-step movement and limited optical zoom where admitted.
- Require an active viewer for movement, fresh administrator and child checks before writes, bounded source lifetime, exclusive control ownership and confirmed setting readback. Malformed control replies leave working video alive.
- Expire observed NVR settings after 30 minutes and clear them when the binding or selected view changes. Unconfirmed writes remain unknown and are never silently retried or rolled back.
- Tighten the existing manual NVR guard and camera-power trials to require explicit child membership.
- All new controls remain experimental and hardware-unconfirmed. Changing a setting without a viewer opens a source and retains an image. See docs/NVR_LIVE_CONTROLS.md for model choices, persistent-setting effects and the reporter retest.

## 0.1.171

- Add the default-off NVR Schedule-to-Home trial with an operator-confirmed NVR timezone, schedule-aware preflight and correlated state checks.
- Keep restoration independent of browser cancellation, retry transient read failures and block further NVR operations after an unconfirmed restore.
- Preserve ownership of diagnostic station reservations and enforce NVR cooldowns before new live sessions.
- This trial temporarily changes the whole NVR and may arm cameras or alarms. Hardware behaviour remains unconfirmed, and manual restoration in Eufy may be required.

## 0.1.170

- Keep distinct push meanings separate when Eufy reuses one event identifier. A doorbell press arriving immediately after a person event now reaches the Home Assistant doorbell sensor, while repeated delivery of the same event remains suppressed.

## 0.1.169

- Add explicit Home Assistant camera actions for cloud recording day lists and calendar hints. Responses omit recording IDs, owner details and playable links.
- Add a manual cloud calendar check in Diagnostics, behind the existing default-off cloud-recording option. Calendar filtering and real-account behaviour remain unconfirmed.
- Add an exact-model S100 connection check that prepares one session without sending a siren command. It separates connection, key-negotiation and counter failures, while audible siren behaviour remains unconfirmed.
- Preserve all normal camera routes and default-off experimental controls. The new metadata actions make cloud requests only when explicitly called.

## 0.1.168

- Add a separately enabled, owner-only NVR camera-power diagnostic that checks the original state, tests one temporary value and attempts verified restoration. It stays off by default and needs observed hardware confirmation.
- Recognise type-95 C31/C30 doorbells in the existing ring-event and Home Assistant doorbell-sensor path. Physical presses and absence of false rings still need reporter confirmation.

## 0.1.167

- Picture download failures now include redacted request paths, the failing request hop and attempt count, making persistent cloud 404 errors easier to investigate without sharing signed URLs.
- Read-only NVR state queries now require a matching reply instead of accepting unsolicited state updates. NVR security writes and restoration remain unavailable.

## 0.1.166

- Handle event notifications containing several picture links by selecting the first nonempty link for the retained snapshot. Literal commas separate links, as in the Android app. Invalid or oversized lists leave the last good image intact.
- Give not-yet-ready cloud pictures a longer, bounded retry window, while preserving motion delivery independently of picture downloads. Cancel discarded responses and stop retries promptly when the gateway closes. These changes still need confirmation against the reported picture failures.

## 0.1.165

- Add an optional read-only FamiLock S3 / S3 Max status check for exact T85V0 devices through HomeBase 3. Diagnostics requests the reported state and battery once without locking, unlocking or changing settings. Hardware confirmation is still needed.
- Keep the new check separate from existing E30 controls, with owner and connection checks, an exclusive HomeBase session, strict encrypted reply matching, cancellation and a cooldown.

## 0.1.164

- Recognise T8910 motion timestamps in milliseconds as well as seconds. Cloud motion fallback consumes cached and rolled-back readings without replay, ignores stale or future events, and expires old push confirmations so they cannot suppress later motion indefinitely. Actual delivery with phone notifications disabled still needs hardware confirmation.
- Add a manual, default-off T8910 local-motion test through HomeBase 2 or 3. It listens for fresh local messages without changing sensor or phone notification settings, rejects competing HomeBase activity and returns candidate counts only. Phone-independent Home Assistant motion remains unconfirmed and is not enabled by this diagnostic.
- Add an explicit On/Off light test for T81A0 Solar Wall Light Cam S120 through HomeBase 3. It requires an owner account and fresh device bindings, sends once and accepts only an authenticated matching acknowledgement. Physical light behaviour remains unconfirmed, and no normal Home Assistant light control or cached light state is added.
- Keep both experiments manual and off by default, with cancellation, bounded lifetimes, privacy-safe results and separate instructions for the smallest useful hardware check.

## 0.1.163

- Expose normal Home Assistant live view for the reporter-confirmed T8E00 through T8N00 and T8140-Z through T9000 pairings when experimental NVR support is enabled. Other pairings remain limited to Diagnostics, and automatic startup snapshots do not consume these NVR sessions.
- Add a manual, default-off standalone C31 continuous-recording index test in Diagnostics. It sends one source-defined query, checks current device and account bindings, and returns structural counts without footage, recording times or encryption identifiers. Hardware behaviour is unconfirmed, and a timeout remains inconclusive.
- Require explicit index-test consent, bounded replies, exclusive session ownership and cancellation on disconnect or page departure. Recording settings, playback support, arming, locks and destructive storage operations are not enabled by this test.

## 0.1.162

- Match the official Eufy login request shape for accounts that previously failed at startup with application error 26108.
- Recover experimental NVR video after a forward sequence discontinuity instead of ending the whole trial.

## 0.1.161

- Correct experimental NVR test-clip timing when the camera declares a different frame rate from the video it sends. Successful clip completion no longer carries a cancelled-stage label.
- Limit the bitrate and encoder buffer of the H.265 browser fallback to reduce oversized H.264 output and delivery backpressure. Browser playback on the reporting setup still needs confirmation.
- Show which fixed cloud operation rejected startup, while keeping account and response details private. Error 26108 remains an unclassified server rejection, with no automatic sign-in or retry added.
- Recheck NVR child, station and account bindings against new inventory reads around the read-only settings test. Identify configured mode as cloud inventory, preserve independently queried camera power, and keep missing local effective-mode readings unknown. Cancelled, expired or changed bindings cannot return stale results.
- Keep NVR arming, camera-power and privacy writes disabled. Reporter hardware playback and control behaviour remain unconfirmed.

## 0.1.160

- Accept the reported T8223 Video Doorbell C31 device type 95 variant behind HomeBase 2 without widening admission to other models.
- Preserve the observed NVR diagnostic video cadence when packaging private test clips, and report successful video delivery as completed instead of failed cancellation.
- Add privacy-safe failure reasons when a standalone T8224 diagnostic call rejects the received video offer.
- Show working feature indicators and separate support-site update dates more clearly.

## 0.1.159

- Correct two receive checks that rejected valid T8E00 keyframe fragments and video replies in the experimental T8N00 NVR video test. Preserve camera selection and bounded receive validation. Hardware playback still needs reporter confirmation.
- Recognise exact NVR heartbeat echoes without counting them as malformed video traffic. The NVR trial remains off by default, and normal Home Assistant NVR streaming and write controls remain disabled.

## 0.1.158
- Preserve the accepted Mega push registration when a later Security registration or activation request fails with an HTTP or network error. Restoration runs once, keeps sign-in intact and does not retry the rejected Security request. Initial Mega rejections remain failures.

- Correct the experimental standalone doorbell video test joining the video service. The test now sends the service-specific join header instead of a bare account token. It remains off by default, and T8224 physical playback still needs confirmation.
- Recover an additional HomeBase 2 v2 event-thumbnail layout safely, so a received motion event can update its event image rather than fail at image decoding. Reporter confirmation is still required.

## 0.1.157

- Read the T8N00 NVR S4 configured and effective modes separately from verified mode-change notifications. Keep mode and camera-power controls disabled. Reject stale or replayed delivery and clear the push-owned reading when notification reception is lost.
- Show validated custom mode titles and the last NVR report time in the read-only Home Assistant effective-mode sensor.
- Match the current Android app routing header on Security picture/video key requests while retaining the existing account sign-in and bounded recovery. Reporter media recovery still needs confirmation.

## 0.1.156

- Add a default-off Diagnostics preview for existing cloud recordings, protected by an API token and private-video consent. It supports plain MP4 and source-defined v8 H.264, produces a checked video-only preview up to two minutes and keeps local HomeBase recordings separate.
- Validate current camera, parent, record and shared-account key ownership before downloading. Keep private URLs and keys out of logs and cancel queued requests, downloads and conversion when the preview is retired.
- Reject unsupported legacy formats, damaged frames and failed authentication. Handle video resolution changes with a fixed-size H.264 preview. Actual cloud recording and shared-account behaviour remain unconfirmed.

## 0.1.155

- Add a default-off, consented private video trial for standalone T8224/type 96 doorbells without a normal streaming connection. The diagnostic checks the clip before download. Hardware and shared-account playback remain unconfirmed.
- Keep camera siren state unknown when the command route has no readback, and preserve unknown HomeBase alarm state until the station reports it.
- Cancel pending experimental NVR or doorbell connections when their trial is stopped, preventing a late video start.

## 0.1.154

- Correct Security-cloud encrypted request headers and add a rate-limited media-key recovery that preserves the signed-in account.
- Share concurrent camera startups, cancel stopped lookups promptly, and use bounded fresh lookups for standalone T8170 cameras.
- Start Home Assistant's normal HLS startup timeout even when the optional idle-timeout setting is off.
- Preserve specific NVR framing failure reasons and rejection counts. Include the queued effective-mode field-source diagnostic. NVR playback and mode controls remain unconfirmed.
- Recover an H.265 viewer converter that stalls after initially producing a picture, using a later complete picture and a fixed retry limit.
- Isolate cached media credentials by device and shared-account owner, reject mismatched or duplicate replies, and share matching key lookups.

## 0.1.153

- Delivers every decoded video fragment from standalone T8200 doorbells so large keyframes reach the viewer instead of being discarded at the 64,000-byte transport boundary.
- Updates the T8200 support note to distinguish confirmed live-video startup from continuous-playback confirmation that still needs reporter hardware testing.

## 0.1.152

- Fix the standalone T8200 doorbell live-start request to match the official client contract. This is limited to exact T8200 direct connections and leaves every other camera on its existing media path.
- Prevent later session-key negotiation from repeating the T8200 start request, and identify the selected path in privacy-safe stream diagnostics.
- Add exact JSON and wire-envelope regression coverage.
- The request contract is verified from an official-client capture. Playable video on physical T8200 hardware still needs reporter confirmation.

## 0.1.151

- Improve the opt-in NVR connection test to accept concealed related-address metadata while preserving strict destination and certificate checks. This corrects a connection compatibility problem but still needs a T9000 hardware retest.
- Correct NVR diagnostics labels for custom guard modes and Geofencing, and preserve those values when actually returned. Missing or unrecognised station readings remain Unknown. Inventory state stays separate from a fresh local read.
- Fix the existing opt-in 60-second Home Assistant HLS timeout so it also starts before the first video segment. Failed startup can now expire instead of leaving the worker retrying indefinitely. The option remains off by default, and recordings and explicit timeouts keep Home Assistant behaviour.
- Add regression coverage through the actual WebRTC candidate parser, malformed metadata checks, guard-mode projections and diagnostics output.

- NVR video playback, effective mode under schedules, arming and camera-power controls remain unconfirmed or unavailable. This release does not claim to fix the HTTP 463 video failures.

## 0.1.150

- Add a Home Assistant Smart Lock E30 auto-lock delay selector with reviewed 30, 60, 90, 120, 150, 180 and 300-second choices. Changes preserve auto-lock enablement, schedules and other lock settings. The existing experimental E30 option remains off by default.
- Add model-specific Home Assistant motion sensitivity controls for T8210, T8113-Z, T8160-C and T8171 on HomeBase 3, plus standalone channel-zero T817L. Higher HA steps always mean greater sensitivity, including the inverted eufyCam 2C scale.
- Add a T8210 HomeBase chime switch and a quiet-hours automation blueprint that supports overnight schedules, checks the dedicated chime control attribute and leaves detection, recording and HA doorbell events enabled.
- Require a fresh settings baseline, one native write and independent readback. Competing peer operations are rejected, and uncertain outcomes invalidate only the affected setting. Unsupported models and connections remain unavailable.

## 0.1.149

- Give Smart Lock E30 initial status queries up to 15 seconds before rejecting a command, while reserving time for confirmed readback.
- Keep E30 controls available after a command is rejected before dispatch, using the existing confirmed state and its original expiry. Uncertain outcomes after dispatch still invalidate state.
- Handle rejected preflight reads safely when the operation budget is exhausted. Motor commands are never retried automatically.

## 0.1.148

- Add default-off Smart Lock E30 T85F1 support with Home Assistant lock/unlock and battery entities through Eufy cloud MQTT.
- Add E30 Auto Lock and notification switches plus audible sound selection, with fresh readback, shared operation limits and no optimistic setting changes.
- Keep E30 support experimental and limited to one standalone lock on the US cloud route. Home Assistant hardware testing, High sound and timed auto-locking remain unconfirmed.
- Include the opt-in fixed-resolution H.265 viewer trial already merged into main.

## 0.1.147

- Restore Home Assistant integration setup when the device registry does not expose the newer scoped identifier lookup.
- Accept the observed flagged and padded NVR reply frames in the default-off T8N00 state and video trials while retaining strict framing checks.

## 0.1.146

- Accept the NVR's variable receive-packet lengths and metadata fields during experimental T9000 trials.
- Decode bounded Zstandard-compressed NVR application frames while preserving strict fragment and memory limits.

## 0.1.145

- Prevent queued Firebase notifications from replaying stale motion, person and doorbell events when the app restarts. Deliveries from the current startup remain available, and suppressed messages are still acknowledged so they do not return on the next connection.
- Accept the standards-valid NVR data-channel offer observed on T8N00 hardware when its media line includes the optional SCTP port token. NVR video and read-state results still need reporter confirmation.
- Let complete H.264 decoder headers override a repeated incorrect H.265 provider hint, fixing the no-output path observed on T8160 while preserving later confirmed streams.

## 0.1.144

- Add privacy-safe failure reasons to experimental NVR video and read-state tests, distinguishing negotiation checks and failed connection steps without logging private connection data.

## 0.1.143

- Add a separate read-only backup AA battery sensor for exact T85V0/type203 locks when authenticated inventory reports that measurement. Missing, invalid, ambiguous and unavailable values stay unknown, and the primary battery is never substituted. A reading arriving later can create the sensor without restarting Home Assistant. Physical accuracy still needs reporter confirmation.

## 0.1.142

- Expand the default-off NVR live-view trial to exact T8140/T8140-Z, T8113-V, T8172, T8162, T8170, T81A0 and T8425 camera types behind T8N00 or T9000 parents. Additional cameras use their first lens. Fresh discovery must match the selected camera, channel and type before video starts. Hardware playback remains unconfirmed.
- Add a separate read-only NVR settings test in Diagnostics. It requests station and selected-camera state without starting video or changing settings, and shows unknown values honestly. Guard-mode and camera-power controls remain unavailable pending physical confirmation.
- Add an optional 60-second Home Assistant HLS idle timeout under the integration's Configure menu. It is off by default, follows viewer requests, preserves recording timeouts and preload behaviour, and can be disabled to restore HA defaults. Battery savings require reporter testing.

## 0.1.141

- Add a default-off, private NVR video trial for T8E00/type301 cameras attached to exact T8N00/type300 or T9000/type27 parents. Enable `experimental_nvr_live`, select the camera in Diagnostics and explicitly request one ten-second clip. This is a test candidate, with physical NVR behaviour still unconfirmed.
- Support H.264 and H.265 in the trial, check fresh camera identity before requesting video, and keep normal Home Assistant streams and NVR controls unavailable.
- Keep trial footage out of retained snapshots and diagnostic media captures. Cancelling closes the original connection, and another trial waits for cleanup. Regional service selection is explicit when automatic discovery cannot identify the correct service.

## 0.1.140

- Reconnect HomeBase-attached camera live view after decoded media stalls. The gateway now makes one bounded restart attempt, then closes the silent source so the viewer can establish a fresh camera session instead of remaining blank indefinitely.
- Preserve the existing startup retry limits and standalone-camera behaviour.

## 0.1.139

- Added an opt-in S100 T84A1 siren test in Diagnostics, with a five-second pulse, an explicit stop button and ordered stop attempts on cleanup. Sound and stop behaviour still need confirmation on S100 hardware. Normal Home Assistant siren support remains disabled.
- Added the previously merged opt-in E30 T8417 pan/tilt trial so owners can test directional movement. Physical movement remains unconfirmed.
- Clarified diagnostic bundle privacy, including optional media and identifying metadata. Bundles are not guaranteed anonymous.
- Included offline NVR reassembly groundwork. This release does not enable NVR live video.

## 0.1.138

- Fix live video startup when a camera's initial codec hint differs from its actual H.264 or H.265 video. The shared stream cache can now correct the provisional format before decoder headers are complete, while preserving established streams.

## 0.1.137

- Keep a previously confirmed HomeBase connection through up to three consecutive background refresh failures, avoiding transient connection-entity flicker while preserving startup and explicit-operation failure handling.
- Correct the read-only T8N00 NVR guard-mode sensor so mode 3 uses its validated account-defined custom title and catalogue mode 47 maps to Geofencing. NVR guard-mode writes remain unavailable.

## 0.1.136

- Correct account-owned encrypted event-picture key lookup while preserving the last valid image when a key is unavailable.
- Stop automatic identity retries when Eufy reports an account login limit.

## 0.1.135

- Decode authenticated V8 event pictures through the matching station owner's account key, allowing this encrypted picture format to update Home Assistant event images.
- Preserve retained images on key or authentication failure and discard delayed push-picture results after a gateway restart.

## 0.1.134

- Improve standalone T8423 live-start compatibility by omitting an optional startup field that this model does not request. Reporter confirmation of intermittent first-start behaviour is still pending.
- Preserve startup behaviour for other standalone cameras and HomeBase-attached cameras.

## 0.1.133

- Add default-off experimental controls in the diagnostics page: standalone T84A1, T8417 and T8423 motion detection, T8423 spotlight enablement and pan/tilt, and T8410 pan/tilt through HomeBase 3.
- Use exact official Android model contracts, submit commands once and require fresh device readback for changed settings. Movement acknowledgements remain separate from physical confirmation. Hardware behaviour still needs testing on each model.
- Keep trials authenticated and separate from normal Home Assistant capabilities. Refuse busy device connections, reject changed routes and clean up sessions on failure or shutdown. Enable experimental_model_controls in the app settings to try them.

## 0.1.132

- Correct reported motion-detection state for standalone Wall Light Cam S100 (T84A1), Indoor Cam E30 (T8417), and Floodlight Cam 2 Pro (T8423). The native state now takes precedence over conflicting legacy values, and missing or invalid native state stays unknown.
- Surface the reported master spotlight setting for those exact models in Home Assistant camera attributes. This setting is separate from the momentary manual light and does not indicate whether the light is currently illuminated.
- Keep motion, spotlight, privacy, PTZ and siren control eligibility unchanged. These state corrections do not establish new hardware control support.

## 0.1.131

- Add gateway-owned diagnostic bundles for HomeBases, standalone cameras, sensors, NVR inventory and other discovered devices. Metadata is the default, with explicit consent for native video, audio and retained pictures.
- Include relative lifecycle/request evidence, capability availability and safe active-source transport counters, with memory, time and size limits and authenticated export/clear actions.
- Add a diagnostics page, a utility using Home Assistant's saved gateway connection, offline integrity checking and standard private email/cloud-sharing instructions. No external research harness is required.
- v0.1.130 was withdrawn. NVR RTC media remains unavailable and is stated explicitly in the bundle manifest and documentation.

## 0.1.129

- Show account-defined names for custom HomeBase guard modes instead of generic Custom 1, Custom 2 and Custom 3 labels.
- Correct the read-only T8N00 NVR guard mode sensor so Geofencing is displayed correctly instead of Custom 1.
- Distinguish cloud registration transport, HTTP, response and timeout failures in privacy-safe diagnostics.

## 0.1.128

- Fix Home Assistant recordings with live AAC audio failing at a segment boundary. Both tracks now start from the same positive transport timestamp, avoiding a first-segment shift that could make audio timestamps move backwards. A fresh standalone C31 recording was used for the reproduction and hardware validation.
- Choose Home Assistant stream timing from the camera's current audio capability when opening a source, rather than only from its startup inventory.

## 0.1.127

- Add Home Assistant switches for RTSP publication and continuous recording on the verified standalone Wired Cam C31 (T817L, device type 10031). Both switches were tested through Home Assistant with fresh camera readback. RTSP video and audio decoded successfully, and a controlled continuous recording played in the Eufy app. Gateway playback of continuous footage remains unavailable.
- Add the `eufy_event_gateway.play_audio` camera action for short AAC-LC 16 kHz mono ADTS files on the verified standalone C31. Playback is limited to 20 seconds and Home Assistant allowlisted paths. Audible playback was confirmed on the camera. Interactive microphone talkback is not included.
- Fix a gateway crash when an encryption-key lookup finishes after its camera connection has closed. Add regression coverage for shutdown, speaker packet handling, HTTP admission and Home Assistant file access.

## 0.1.126

- Add hardware-tested standalone Wired Cam C31 controls, SD event playback, live AAC audio and timed siren support for the exact T817L type 10031 channel-zero route.
- Add a default-off, bounded private capture for failed event pictures so their original response can be diagnosed without exposing it through normal logs or Home Assistant diagnostics.
- Add privacy-safe diagnostics for custom guard-mode metadata, failed stream sequence ranges and unknown numeric HTTP 463 application errors.
- Record confirmed T8900 signal-strength readback through HomeBase 3 and the failed standalone T8172 live-view and snapshot route without changing camera admission.

## 0.1.125

- Add hardware-verified standalone C31 saved-position movement, manual light actions and schedule-backed cruise controls on the exact direct T817L route.
- Keep C31 preset movement connected until travel finishes and authenticate the observed control replies without widening adjacent model or HomeBase routes.
- Correct the HomeBase prompt-volume range to the hardware-confirmed 1 to 26 values and update the compatibility notes for verified storage, alarm tone, guard mode and siren behaviour.

## 0.1.124

- Add SoloCam E30 (T8171) standalone discovery and refresh camera names and HomeBase bindings without restarting the gateway.
- Add hardware-verified standalone infrared modes, motion detection, AI tracking, streaming quality, recorded-audio controls and selection of existing presets.
- Support SoloCam E30 standalone microSD event browsing and authenticated, seekable playback with audio in Home Assistant.
- Support verified SoloCam E30 live video and audio, infrared controls, saved-event playback and existing preset movement through HomeBase 3.
- Correct attached SoloCam video decoding and preserve verified child settings during HomeBase refreshes.
- Protect shared HomeBase recording downloads from conflicting sibling-camera activity and report clearer live-stream failure reasons.
- Keep unverified HomeBase SoloCam AI tracking, motion, quality and recorded-audio writes unavailable. Preset creation and editing remain unsupported.
- Admit T8220 doorbells connected through HomeBase 2 for further hardware testing.

## 0.1.123

- Restart a silent H.265 viewer conversion from a later complete keyframe, with a five-second delay and two-retry limit, while keeping the camera source and waiting Home Assistant viewer open.
- Report the bounded decoder-restart count in the privacy-safe viewer summary.

## 0.1.122

- Add a response-only `get_stream_url` action that starts Home Assistant's HLS provider and returns its temporary URL for automations, local restreamers and compatible players without exposing the private gateway URL or bearer token.

## 0.1.121

- Recover a saved Mega session once when Eufy returns HTTP 463 for an expired request identity, without forcing a new login or retrying unrelated failures.
- Document the separate network directions required for HomeBase-attached camera media and HomeBase state on a tested isolated VLAN.

## 0.1.120

- Restore the proven Mega notification registration after Security push activation is rejected, avoiding the repeated activation cycle that could leave fresh camera events unavailable.
- Keep push delivery marked as degraded until a real event confirms it, while cameras, snapshots and live view remain available.

## 0.1.119

- Keep cameras and snapshots available when Eufy rejects push registration or activation, instead of failing provider startup.
- Retry push registration in the background up to five times and show degraded push status in the event-delivery diagnostics and logs until it succeeds.
- Add tests for rejected activation, recovery, retry limits and shutdown.
- Event delivery is not yet confirmed as restored on affected setups.
- Recover a rejected saved login once when inventory returns HTTP 401, while preserving CAPTCHA and verification prompts.

## 0.1.118

- Keep the provider available when Mega and Security accept push registration but the final activation check is still unconfirmed. Diagnostics now show that state without claiming event delivery works.
- Admit the T8W11C type 10010 camera path as ready to test while keeping media availability dependent on a usable route.
- Treat a zero RSSI report as unavailable and add privacy-safe event-image format and size diagnostics.
- Document the latest T8162 HomeBase 3, T8423 stream cleanup, VLAN reachability, and T8W11C evidence boundaries.

## 0.1.117

- Start reopened and additional live viewers from the current complete keyframe, preserving matching decoder headers and multi-slice pictures.
- Recover silently dropped push connections and report reconnect and shutdown state accurately.
- Preserve known HomeBase state when local reads omit values, while clearing stale effective mode after a guard-mode change.
- Refresh cached Home Assistant stream credentials without restarting healthy live views, including idle streams.
- Clarify privacy-safe custom-mode and video startup diagnostics without guessing custom mode names.

## 0.1.116

- Serialize concurrent cloud requests, share per-host identity exchanges, and decode responses with their originating identity.
- Reject failed HTTP responses and invalid signed ciphertext without including private server bodies in errors.
- Keep restored verification-only sessions at the user prompt and cancel active and queued cloud work during shutdown.
- Bound cloud and image bodies while streaming and reject declared-length mismatches before parsing.
- Add a read-only cloud history metadata API for admitted cameras, with shared-owner preservation and no playback, keys, URLs or deletion.
- Add a privacy-safe HomeBase custom-mode metadata diagnostic without changing security mode labels or numbers.
- Complete the Android receiver login before asking Security to activate its push token, avoiding startup failure for newly registered tokens.

## 0.1.115

- Keep the T8N00 guard-mode sensor current through the periodic account refresh.
- Reuse a valid saved account session when an old verification code remains in app configuration.

## 0.1.114

- Publish supported child-sensor readings obtained during an existing HomeBase refresh, including contact state and late telemetry.

- Expose optional secondary firmware, update availability and model-limited audio, quality and solar readings without adding controls.

- Report T8170 recording policy without changing camera configuration.
- Do not advertise PPCS media or controls through RTC-only T9000 and T8N00 stations.

- Close stalled shared video connections cleanly while preserving the retained camera picture.

- Report camera rotation, status-indicator and sound-detection configuration without adding controls.
- Expose validated T8210/T8214 chime configuration and T8210 quality/compression settings as read-only attributes.
- Complete Security push registration and activation using the existing Mega session, with explicit rejection handling.

## 0.1.113

- Keep camera cards populated with durable last-good snapshots through gateway and Home Assistant restarts, with a labelled waiting image only before any picture is available.
- Recover event-picture geometry and contrast instead of forcing an incorrect fixed JPEG header, and repair previously retained affected pictures on startup.
- Expose Last event image as a Home Assistant image entity so automatic Security pages no longer show a second camera tile. Preserve existing event-camera references as hidden compatibility entries.
- Retry failed initial snapshot captures on later inventory refreshes with a cooldown and a limited attempt budget.
- Show reported camera firmware, hardware version, signal strength and allowlisted audio settings when available.
- Withdraw the failed SoloCam L40 light-control path while preserving the separately confirmed Floodlight control path.

## 0.1.112

- Improve live-video recovery when packets arrive out of order or are retransmitted.
- Improve direct-device connection attempts by registering multiple UDP source ports and retaining the successful route.
- Read event details and device identity from nested push notifications more reliably.
- Allow Home Assistant device removal when a successful fresh gateway inventory confirms the device is no longer present.
- Suppress misleading battery readings on externally powered T8410 and T84A1 cameras.
- Add supported light controls for T8123 and T8441 cameras, with physical-device confirmation still required.
- Improve event-image diagnostics for notifications whose image format isn't supported yet.

## 0.1.111

- Add a separate Event image camera entity for every discovered camera. It retains the latest valid event picture without replacing a fresher live still on the main camera.

## 0.1.110

- Expose the NVR S4's reported guard mode as read-only station state without enabling unproven arm, disarm, or media controls.
- Record confirmed T8910 motion delivery through HomeBase 2 and report routed sensor pushes as handled.
- Document that T8910 event delivery requires notifications to be enabled for the sensor in the active Eufy mode.

## 0.1.109

- Start H.265 viewer conversion from the latest random-access frame and keep feeding the source chunk that opened the converter.
- Admit the original T8111 eufyCam through its reported ready HomeBase 3 route for hardware testing.

## 0.1.108

- Switch direct-camera media retries to the negotiated session after key exchange while retaining the legacy first-start fallback.
- Refresh eligible standalone alarm capabilities before Home Assistant creates entities, without making a failed camera read block integration setup.
- Keep the last recognized person through a plain T8214 doorbell press.
- Prevent a push-event thumbnail from replacing a retained live camera frame.

## 0.1.107

- Admit eufyCam S4 T8172 type 89 for hardware testing through its reported ready HomeBase 3 route.
- Reassert standalone camera media only after a genuine frame stall so short H.265 bursts can recover without resetting an active stream.
- Hide motion detection controls on standalone routes until their level-two key exchange is proven, avoiding a control that cannot be sent on T8123 hardware.
- Add a bounded one-time HomeBase 2 SD diagnostic for the raw result, total MiB, and free MiB fields while keeping unknown status values unmapped.

## 0.1.106

- Restore T8214 doorbell presses when style-3 notifications carry no detection evidence, while retaining motion, person, and familiar-person updates.
- Remove the unproven direct T84A1 siren entity after hardware testing showed the attached-camera command does not operate this standalone model.
- Admit the reported standalone T814XS solar variant as Mega type 10039 for hardware testing.
- Suppress battery-shaped placeholder values on the mains-powered T8600.

## 0.1.105

- Add bounded direct siren start and stop actions for T84A1 cameras while keeping physical confirmation pending.

## 0.1.104

- Add T817L preset-position actions plus physically verified AI-tracking and automatic-cruise on and off actions.
- Add read-only HomeBase 2 SD-card status and capacity support using its generation-specific local query.
- Add standalone camera Home, Away, and Disarmed controls, with fresh local state readback required before Home Assistant reports success.
- Expose Eufy Custom 1, Custom 2, and Custom 3 through Home Assistant's Custom Bypass, Night, and Vacation alarm actions, contributed by @svdbeemt in PR #209.
- Add separate package-delivered and package-taken detection entities instead of discarding those push events.
- Add diagnostic signal-strength sensors for security accessories that report the verified RSSI parameter.
- Add the Danish translation contributed by @BalooDK in PR #217. Thanks for helping make the integration accessible to more people.
- Stop refreshing cached Home Assistant stream sources when no active stream consumer remains.
- Add acknowledged direct-camera motion control for T8123 and probe the LAN endpoint advertised by T9000 discovery.
- Add privacy-safe per-viewer lifecycle evidence that distinguishes source delivery, HTTP startup, stalls, and backpressure.
- Add a privacy-safe raw parameter diagnostic for T8416 and T8417 without exposing an unverified control or claiming physical state.

## 0.1.103

- Add codec-independent viewer delivery diagnostics that separate camera input, converted output, HTTP delivery, stalls, and client backpressure.
- Include privacy-safe push receiver state and aggregate delivery outcomes in Home Assistant diagnostics without payloads, device identities, or exact event times.
- Generate a support catalogue from the device YAML records and reject admitted devices without a typed catalogue row.
- Cover confirmed motion-detection reads for the tested doorbell, T817L Wired Cam C31, and T8113-Z families.

## 0.1.102

- Accept an additional encrypted media length form reported by standalone T8425 and T8426 cameras while keeping the validated outer frame boundary as the safety limit.
- Force stalled media conversion workers to exit after a camera session closes, preventing abandoned workers from continuing to consume CPU.

## 0.1.101

- Add timed on and off actions for the compatible T81A0 camera light.
- Add the T8110 eufyCam C35 to the existing HomeBase 3 camera handler for hardware testing, while preserving its reported battery state.
- Keep closed live-view and snapshot converter pipes from stopping the gateway during overlapping media sessions.
- Wait for complete H.265 decoder configuration and a keyframe before starting viewer conversion, preventing FFmpeg from starting with incomplete camera headers.

## 0.1.100

- Accept the complete-frame length form used by direct-camera encrypted video startup, so affected cameras can retain the decoder setup frame.
- Admit T8123, T8420, and T8441 cameras through the existing handler for real-hardware discovery, controls, event, snapshot, and live-view testing.

## 0.1.99

- Accept the standalone encrypted video length reported by the T8426 so its decoder setup can reach Home Assistant.
- Refresh signed camera stream URLs before they expire so Home Assistant reconnects do not loop on 401 responses.

## 0.1.98

- Keep motion active for every generic security notification while also emitting person, vehicle, pet, dog, crying, and sound events when the push contains matching structured evidence.
- Add privacy-safe standalone camera video diagnostics that identify the media decode stage which rejected an encrypted frame.

## 0.1.97

- Admit the standalone T8130 SoloCam E20, T8131 SoloCam E40, and T8B00 SoloCam C210 through the existing direct-camera handler as ready to test.
- Record the latest HomeBase 2 motion and person-event results for T8113 and T8140-R, plus the standalone T8426 media result.
- Align the public device list and implementation backlog with the current hardware evidence.

## 0.1.96

- Retry HomeBase state discovery through both LAN broadcast and the current private address, including bounded nearby UDP ports, so station entities can recover when the first local lookup is missed.
- The Home Assistant i18n engine is now up and running, with translatable entity names and selectable values, contributor-friendly YAML sources, and generated runtime JSON. Translators are wanted for the first community language files.

## 0.1.95

- Fixed repeating HomeBase camera stream restarts while valid video frames are still arriving.
- Restored motion events for cameras that use the generic HomeBase security notification, including person events when Eufy supplies the person marker.
- Made fresh snapshot captures wait for a live camera frame instead of accepting a concurrent event image.
- Added the standalone T8426 Floodlight Camera E30 as ready to test.

## 0.1.94

- Add privacy-safe timing counters around HomeBase H.265 viewer conversion to separate camera input pauses from conversion output pauses.
- Report viewer backpressure counts and maximum queued bytes when a converted stream closes.

## 0.1.93

- Calculate HomeBase 3 HDD free space from the unused video partition, including the system areas that the Eufy app counts as used.
- Preserve the existing fallback for HomeBase storage responses that do not include partition figures.

## 0.1.92

- Give Home Assistant usable arrival timestamps for raw camera video, preventing its stream worker from repeatedly closing and reopening otherwise healthy live views.
- Add a hosted integration contract check for the Home Assistant stream option.

## 0.1.91

- Retain bounded Firebase sibling fields when a decoded Eufy payload entry is also present, allowing HomeBase 2 camera identity to reach motion-event normalization.
- Add privacy-safe receipt flags for sibling device, station, and event fields without logging their values.

## 0.1.90

- Use the T8210-family direct Auto night vision command instead of the unrelated three-mode night vision command.
- Read and confirm the dedicated Auto night vision value from both cloud inventory and current HomeBase child state.

## 0.1.89

- Prefer fresh allowlisted child-device values reported by the HomeBase over older cloud inventory values, including battery level and night vision mode.
- Log the cloud and live battery figures when a HomeBase reports a new local battery value, without exposing device identifiers or arbitrary parameters.
- Keep signed live-view URLs valid through Home Assistant's retry window so a delayed retry does not fail with an authorization error.

## 0.1.88

- Adds a delayed cloud fallback for standalone PIR motion sensors when their realtime push does not reach the gateway.
- Exposes the cloud-reported PIR event time through the sensor last-seen diagnostic and logs timestamp transitions without device identifiers.
- Prevents the cloud fallback from replaying historical motion at startup or duplicating a motion push that already worked.

## 0.1.87

- Add a privacy-safe Firebase delivery receipt before duplicate filtering and push parsing to diagnose missing sensor events.

## 0.1.86

- Add a once-per-start HomeBase 3 HDD diagnostic with exact numeric and boolean storage fields, calculated byte totals, and redacted text values.

## 0.1.85

- Refresh expiring PPCS lookup keys before new camera sessions, avoiding stale credentials during long-running gateway sessions.
- Start H.264 snapshots and live viewers from a complete decoder boundary, and avoid feeding the opening media chunk to FFmpeg twice.
- Add privacy-safe H.265 viewer conversion counters so blank playback can be separated from camera transport and decoder failures.

## 0.1.84

- Keep successfully decrypted HomeBase 2 keyframe continuations for access-unit reassembly instead of rejecting chunks that begin part-way through a NAL.

## 0.1.83

- Admit T8140-R and T8140R eufyCam 2 Pro cameras through the existing HomeBase camera handler.
- Add an opt-in Help test this device action for exact ready-to-test camera models, with a reviewable GitHub report link and no background upload.
- Include privacy-safe device catalogue evidence in Home Assistant diagnostics without local names, serials, payloads, or exact event times.
- Accept legacy HomeBase 2 keyframes that use four-byte NAL length prefixes, preserving the H.264 decoder setup needed before later video frames can play.

## 0.1.82

- Use the T8010 HomeBase 2 direct encrypted media-stop command before retrying or closing camera streams, replacing the newer stop envelope that this generation ignores.
- Report the selected HomeBase stop protocol in privacy-safe stream diagnostics.

## 0.1.81

- Reset stale HomeBase-attached media with an explicit stop before retrying or closing, so a new capture can begin with codec configuration and an IDR frame.
- Report HomeBase media stop attempts alongside startup counts in privacy-safe stream diagnostics.

## 0.1.80

- Scope Home Assistant device-registry lookups to the owning config entry, removing the deprecated ambiguous lookup scheduled for removal in Home Assistant 2027.8.

## 0.1.79

- Keep the general Motion entity active for person and other visual camera detections.
- Report invalid snapshot paths and gateway capture failures as useful Home Assistant action errors.

## 0.1.78

- Add directed LAN discovery for HomeBases when broadcast lookup is blocked by container or network boundaries.
- Reassert attached-camera media starts until complete codec configuration and an IDR make the stream decoder-ready.
- Recognise untyped four-byte HomeBase command acknowledgements instead of waiting for the readback fallback.
- Report redacted viewer and snapshot conversion failures through the gateway log.

## 0.1.77

- Align HomeBase cloud candidate handling and attached-camera media starts, removing unsupported legacy branches introduced in the previous release.
- Convert confirmed H.265 live streams to a shared low-latency H.264 viewer feed when a HomeBase ignores the requested H.264 codec.
- Keep native H.264 live streams on the direct path and retain original codecs for snapshots and recordings.

## 0.1.76

- Complete the PPCS relay and TURN handshake used when a HomeBase cannot be reached through a direct peer address.
- Use the legacy live-start command required by HomeBase firmware before 2.0.9.7.
- Prefer recognisable H.264 or H.265 decoder setup over a conflicting HomeBase frame marker, while retaining the marker as a fallback for ambiguous media.
- Increase the PPCS UDP receive buffer and report privacy-safe direct, relay, and TURN lookup progress in stream summaries.

## 0.1.75

- Honour Home Assistant siren durations for both camera and HomeBase siren entities.
- Repair the JPEG header used to reconstruct wrapped event images.
- Preserve HomeBase video codec metadata so H.264 frames are not misidentified as H.265 during live view, snapshot, or recording startup.
- Add confirmed guard-mode reads and writes for HomeBase 2 on firmware that supports the current command protocol, without enabling HomeBase 3-only controls.

## 0.1.74

- Generate camera, sensor, HomeBase, and non-camera runtime admission data from the human-edited device catalogue.
- Remove the duplicate hand-written TypeScript compatibility ledger.
- Distinguish recognised devices, hardware-ready test candidates, and supported handlers without automatically admitting every known product.
- Add 53 accessory records, including locks, sensors, sirens, keypads, safes, trackers, chimes, remotes, and SmartDrop.
- Reconcile the T7402, T7403, and T87B4 numeric type mappings and retain the conflicting T8224 type 95 and 96 evidence.

## 0.1.73

- Normalise device catalogue IDs to their primary model code and retain readable display names in filenames.
- Keep short variant suffixes only for the four model codes that identify multiple records.
- Add validation that filenames retain a model and display slug, unique IDs use their model code, and shared models document their variant rule.
- Remove the remaining source-specific identifier wording from catalogue records.

## 0.1.72

- Remove reference-source names, locations, excerpts, and cross-reference fields from the public device catalogue.
- Add a catalogue validation gate that rejects those markers if they are introduced again.
- Keep the neutral device facts, properties, selectable values, evidence levels, and confirmed hardware results.

## 0.1.71

- Add a read-only HomeBase 2 mode check that exposes configured and effective security modes only after a successful local read. HomeBase 2 writes remain disabled until hardware confirmation.
- Add a contributor-editable catalogue covering 81 devices, 7,154 capability entries, and 3,756 selectable values, with evidence and conflicts kept alongside each device.
- Record the fully confirmed T817L night vision mapping for PureColor, Infrared, and Spotlight in the detailed device catalogue.

## 0.1.70

- Retry night vision mode writes over the HomeBase camera route so brief UDP loss does not leave a successful selection reported as failed.
- Record the hardware-confirmed T817L night vision mapping: PureColor, Infrared, and Spotlight.

## 0.1.69

- Mirror device-specific night controls, using Colour on known low-light colour models, Off on spotlight-only cameras, and an Auto night vision switch for doorbells.

## 0.1.68

- Use HomeBase 3's usable HDD capacity and decimal used-space value so total and free storage match the Eufy app.
- Admit eufyCam 2 model T8114 with Mega device type 9 through an available HomeBase camera route.
- Add a night-vision mode select for HomeBase-attached cameras that report the setting.
- Refresh existing Home Assistant device names when Eufy inventory reports a rename, while preserving Home Assistant user overrides.

## 0.1.67

- Offer camera siren control from reported capability evidence instead of one camera type, and add the HomeBase siren trigger and stop path.

## 0.1.66

- Add a camera siren entity using the camera's own duration timer and explicit stop command.
- Record a real-device T8113-Z siren test in the compatibility evidence.

## 0.1.65

- Resynchronise PPCS command streams after short dropped-byte tails so supported cameras can continue assembling live video and snapshots.

## 0.1.64

- Admit eufyCam E40 inventory type 49 through the existing HomeBase 2 camera route. Discovery and media still need reporter confirmation.

## 0.1.63

- Admit T8400 and T8419 camera inventory types 30 and 10009 while keeping media and event support evidence-gated.
- Enable T8224 doorbell-press events after reporter-confirmed type 96 push evidence.

## 0.1.62

- Add confirmed camera motion-detection switches for supported HomeBase-attached cameras.
- Correct PPCS media assembly for decoded frame lengths.
- Correct T817L classification so it does not expose a Doorbell sensor.

## 0.1.61

- Admit Eufy device type 96 as a camera for T8224 inventory while keeping doorbell press support evidence-gated.
- Name the admission roles for the T8224, T85D0, and T85V0 device types so model strings cannot silently override reported numeric identity.

## 0.1.60

- Reassemble complete PPCS media access units before stream consumers receive bytes.
- Resolve direct and HomeBase-attached media protection through one authenticated path.
- Make camera stream replacement generation-safe and refresh retained Home Assistant images from committed revisions.
- Add canonical device routing, observed-state precedence, and split gateway evidence tooling.

## 0.1.59

- Add a capability-gated Camera enabled switch for cameras that report a master enablement value and have a ready PPCS control route.
- Send enablement writes through the camera's negotiated PPCS session and publish the new Home Assistant state only after fresh cloud inventory confirms it.
- Add regression coverage for the reported state polarity and bounded control-command body. Real-device confirmation remains pending.

## 0.1.58

- Added authenticated ECC-wrapped AES-GCM PPCS video decoding for cameras that mix protected frames with clear Annex-B media, while retaining the existing legacy RSA media path.
- Added regression coverage for authenticated keyframes, cached media keys on delta frames, and rejection of tampered media.

## 0.1.57

- Admit eufyCam C37 T814X, Mega camera type 10037, through its reported ready HomeBase 3 route. Discovery, events, snapshots, and live video await reporter testing.
- Allow up to 30 seconds for a fresh snapshot so slower cameras can complete peer lookup and produce a decodable frame without changing live-view or clip limits.
- Update device coverage with confirmed T8142-Z snapshots and live video, the intermittent T81A0 fresh-capture boundary, the mixed T84A1 bootstrap results, and the non-camera T85D0 classification.

## 0.1.56

- Fix stalled HTTP viewers when reopening a stopped camera stream by waiting for fresh codec headers and sending HTTP headers only once.
- Admit SoloCam E30 T8171, Mega camera type 88, through its reported HomeBase route. Hardware discovery, events, snapshots, and live video await reporter testing.
- Update device coverage with confirmed C20 and S100 live video, T8423 event snapshots, and the remaining T9000, T8417, T85V0, and T8214 playback limitations.

## 0.1.55

- Recognize H.265 VPS, SPS, and PPS headers when starting Home Assistant live viewers and retained-image extraction.
- Reissue a standalone camera's media start while it sends only delta frames, giving the camera another bounded chance to announce a decodable keyframe.
- Record direct-media start attempts in privacy-safe stream summaries.
- Record confirmed HomeBase 3 discovery and live video for SoloCam S230 / S40 T8124.

## 0.1.54

- Admit SoloCam S230 / S40 T8124 as Mega camera type 62 through its reported HomeBase route. Discovery, events, snapshots, and live video still need reporter confirmation on real hardware.

## 0.1.53

- Recover from Mega error 4404 by replacing and persisting the rejected request identity once, then use the existing login recovery if the fresh identity is also rejected.
- Accept Home Assistant's positional code argument for HomeBase Away, Home, and Disarm commands.
- Admit Floodlight Cam T8423, Indoor Cam T8417, and Familock T85V0 inventory through their reported HomeBase camera routes. These paths still need reporter confirmation on real hardware, and the T85V0 does not expose lock controls.
- Add privacy-safe video codec, NAL type, and codec bootstrap diagnostics to camera stream close summaries.

## 0.1.52

- Clear completed provider stop timers so a failed snapshot cannot leave later Home Assistant live-view requests stuck before stream startup.
- Keep the existing PPCS command, frame parsing, and HomeBase media paths unchanged.

## 0.1.51

- Retry PPCS peer discovery throughout the connection window and send the app-compatible cloud lookup forms once the gateway's routed address is known.
- Accept direct and relay lookup responses and probe the bounded UDP port neighbourhood used when NAT remaps a HomeBase connection. This targets the T9000 lookup timeout reported in issue 27 without changing either media path.

## 0.1.50

- Label standalone-camera live-start commands with the level-one signature and frame type expected by direct PPCS cameras. This addresses the T84A1 path that connected and accepted commands but never returned a video frame.

## 0.1.49

- Admit the T8142-Z / eufyCam 2C Pro as Mega camera type 15 through its reported HomeBase 2 route. Discovery, events, snapshots, and live video still need confirmation on this model.
- Use days-since-last-charging only when Eufy's established device inventory supplies it. The newer inventory's placeholder zero is no longer exposed as a real reading.
- Record community confirmation of HomeBase 3 alarm-panel state, guard-mode switching, and alarm-tone selection.
- Keep the hardware-verified v0.1.48 H.264 framing and viewer-bootstrap path unchanged.

## 0.1.48

- Send HTTP response headers before writing cached H.264 codec data to repeat live-view connections. This prevents a returning Home Assistant viewer from receiving video bytes before the stream response is established.
- Confirm live streaming on T817L, T8210, and three T8113-Z cameras using the packaged stream-framing and codec-bootstrap fixes.

## 0.1.47

- Preserve length-prefixed H.264 NAL units across PPCS video-frame boundaries before converting them to Annex-B. This covers the T8210 stream whose declared 252-byte NAL arrived over more than one gateway frame.
- Hold each Home Assistant live-view response until the stream has supplied SPS and PPS codec headers, then prepend those headers for both initial and repeat viewers. This prevents go2rtc from probing a stream at an SEI or slice NAL and rejecting an otherwise valid camera stream.

## 0.1.46

- Convert complete four-byte length-prefixed camera video payloads to Annex-B before handing them to Home Assistant. This addresses the T817L `unsupported header: 0000003f...` playback failure while leaving existing Annex-B streams unchanged.

## 0.1.45

- Ignore duplicate and stale PPCS datagrams instead of feeding retransmitted bytes into the media parser.
- Discard incomplete command payloads after a true datagram loss and resume only from a complete PPCS command header.
- Decode each encrypted media frame with its own wrapped key and leave later plaintext frames untouched. This prevents a mixed T817L stream being corrupted by a cached key from an earlier frame.

## 0.1.44

- Read the HomeBase camera channel from the current PPCS frame before advancing the parser buffer. This prevents valid requested-camera video from being rejected as sibling media.

## 0.1.43

- Report PPCS sessions that end naturally, including a privacy-safe close reason and their final media counters.
- End a connected camera session after 20 seconds without its first usable video frame, allowing Home Assistant to retry instead of retaining a silent stream.

## 0.1.42

- Keep HomeBase camera streams isolated to their requested camera channel. Sibling-camera media no longer reaches the wrong Home Assistant stream or suppresses its retry cycle.
- Add a privacy-safe `foreign_video_frames` stream diagnostic for confirming HomeBase camera handovers.

## 0.1.41

- Restore the missing Home Assistant integration domain import used by the T817L entity migration, so existing entries can start.

## 0.1.40

- Stop re-sending a HomeBase camera's full media-start command while its frames are flowing. The command is reasserted only during startup or after a genuine stall, preventing T8210 live-view resets and jumps.

## 0.1.39

- Add privacy-safe PPCS frame-shape diagnostics for data channels, command IDs, signature modes, bounded payload lengths, sequence gaps, parser state, and video-output outcomes.
- Log explicit live-view and fresh-snapshot request markers before Home Assistant media requests enter the camera transport.
- Read **Days since last charging** from Eufy's Security device inventory, which supplies the current value when the newer Mega inventory returns a placeholder zero.

## 0.1.38

- Admit the standalone T8200 / Mega type 5 as a doorbell camera through its self-parented direct PPCS route, including the existing doorbell press entity.
- Add a diagnostic **Days since last charging** sensor when Eufy's cloud inventory reports its validated `charging_days` value.

## 0.1.37

- Add a privacy-safe live PPCS probe for battery-history parameter 3100. Support logs report only bounded JSON field names and structural types, never timestamps, measurements, account data, or device identifiers.

## 0.1.36

- Discover T8010 HomeBase 2 as a read-only Home Assistant device with firmware, inventory availability, and child-camera route readiness, without enabling unverified T8030 controls.
- Log privacy-safe snapshot, clip, and PPCS failure stages with model, route, and bounded transport counters so direct-camera media failures can be diagnosed without device identifiers or packet data.

## 0.1.35

- Clarify that Home Assistant must be fully restarted after updating the integration, and that the HACS integration and app are updated separately.

## 0.1.34

- Attempt each missing startup snapshot only once per gateway run instead of retrying after every inventory refresh.
- Suppress repeated state pulses for two-stage push deliveries while retaining a thumbnail that arrives on the later delivery.

## 0.1.33

- Retry authenticated push-thumbnail downloads after brief HTTP 404 responses while Eufy's cloud object is still becoming available.
- Log successful retained push snapshots explicitly so notification-image recovery can be confirmed from privacy-safe support logs.

## 0.1.32

- Restore the Home Assistant app's displayed release history by backfilling its changelog for versions 0.1.27 through 0.1.31.
- Enforce the current release heading in both the repository and app-facing changelogs as part of the release consistency check.

## 0.1.31

- Authenticate temporary Eufy event-image downloads, follow only the expected object-store redirect without forwarding credentials, and retain attributed thumbnails independently of event classification.
- Add distinct transient sensors for pet, vehicle, dog, crying, sound, stranger, and stranded-package detections from the expanded Eufy push-event vocabulary.
- De-duplicate follow-up notification deliveries and summarize repeated HomeBase refresh failures instead of logging the same warning every minute.

## 0.1.30

- Confirm T8030 writes through fresh readback when an acknowledgement times out, without resending the command; log station-command outcomes and surface safe gateway errors in Home Assistant.

## 0.1.29

- Correct the USB-C-powered T817L classification: suppress its battery-shaped compatibility fields and remove battery entities created by v0.1.28 during upgrade.

## 0.1.28

- Add camera and doorbell battery percentage, charging, health, and temperature entities when the corresponding Mega inventory fields are present.
- Add a normalized standalone-sensor API and Home Assistant devices for supported contact, PIR motion, battery percentage, and last-seen state.
- Route contact open or closed pushes and transient PIR motion pushes into Home Assistant, with a 60-second inventory refresh for persisted readings.
- Keep capability decisions evidence-based: mains-powered camera sentinels do not create battery entities, and standalone sensor entities appear only for reported fields or recognized PIR types.
- Document the Home Assistant integration's module ownership, entity lifecycle, protocol boundaries, and non-obvious state behaviour under the project-wide Python commenting standard.

## 0.1.27

- Log privacy-safe capability groups for cameras, doorbells, HomeBase 3, and standalone sensors. The groups show known-type admission, route readiness, reported core evidence, and which gateway paths can be offered without printing device identifiers or raw values.
- Add authenticated gateway capability endpoints so a discovered device can be compared with the current gateway support paths before Home Assistant entities are considered.
- Use DSK keys fetched during the current inventory pass when deciding whether a camera's media route is ready.
- Unknown camera-like rows are marked for review, not automatically accepted. Battery reads and standalone sensor state remain discovery-only; this release adds no battery or sensor entities to Home Assistant.

## 0.1.26

- Handle snapshot and clip timer rejections as soon as their promises are created. A timeout during slow PPCS startup now reaches the capture or recording caller instead of triggering the process-level unhandled-rejection exit.
- Admit Mega camera types 26 (`T8162`), 47 (`T8425`), 48 (`T8170`), and 10005 (`T81A0`) through an inventoried parent peer with a camera channel, PPCS connection, and DSK key.
- Keep T9000/type 27 out of the camera and managed-station inventories. It remains an eligible PPCS parent for its cameras. Station command behaviour and media on the reported hardware still need testing.

## 0.1.25

- Admit Mega types 94 (`T8214` Video Doorbell E340) and 104 (`T8416` Indoor Cam S350) through their inventoried parent PPCS peers.
- Classify the E340 as a doorbell so its camera state includes the existing press sensor. Press-event routing on this model remains unverified.
- Keep the `T8023` MiniBase Chime outside the camera and HomeBase entity lists; its inventory connection may serve the E340's media path.

## 0.1.24

- Register for camera notifications as the Eufy Android app instead of a Chromium web-push client. The old subscription could connect to Firebase but delivered metadata-only messages.
- Normalize local motion (`3101`), person (`3102`), and T8210 doorbell press (`3103`) payloads from the new Android FCM transport.
- Report delivery and routing with payload-free logs, and include `npm run debug:push` for local checks without Home Assistant or PPCS.
- Persist the Android receiver identity and delivered message IDs so a restart can reconnect without replaying old notifications.

## 0.1.23

- Admit eufyCam S300 / 3C (`T8161`, Mega type 23) as a HomeBase-attached camera. The reporter's inventory had the station, channel, PPCS, and DSK prerequisites, but real-device discovery, events, snapshots, and live video still need confirmation.

## 0.1.22

- Include the merged HomeBase 3 device, alarm, guard-mode, storage, volume, and tone support for the next versioned app update. Hardware confirmation of command framing, storage units and status meanings, writable ranges, and siren stop codes is still required.
- Admit Mega device type 63 (T8134/SoloCam C20) as a camera when its inventory provides the required HomeBase and PPCS prerequisites. Discovery, events, snapshots, and live video still need hardware testing.
- Add the first standalone PPCS route for the Wired Wall Light Cam S100 (`T84A1`, Mega type 151). The gateway now uses an eligible parentless camera's own peer connection and DSK key rather than requiring a HomeBase.
- Log a privacy-safe summary of every normalized push and a payload-free receipt when a push cannot be normalized. Inventory diagnostics also identify HomeBase, direct, and unavailable stream routes without exposing device identity or connection values. S100 discovery, events, snapshots, and live video still need hardware testing.
- Run the app on the host network so local PPCS UDP discovery can reach Eufy devices on the LAN while keeping the gateway API port unmapped by default.
- Correct the HomeBase local-lookup and camera-check PPCS request headers.
- Convert HomeBase storage figures from the device's MiB values to bytes before publishing them to Home Assistant.
- Present HomeBase storage capacity in gigabytes with two-decimal display precision.

## 0.1.21

- Add HomeBase 3 as its own Home Assistant device with model, firmware, inventory availability, and separate PPCS connection diagnostics.
- Add a code-free alarm panel for Away, Home, and Disarmed, plus configured and effective guard-mode entities for Schedule, Geofencing, and Custom 1 through 3.
- Follow guard-mode and siren changes received through Eufy push notifications, with a 60-second PPCS recovery poll that waits while the HomeBase is serving camera media.
- Add read-only eMMC and HDD or SSD capacity, free-space, and device-status sensors.
- Add alarm volume, prompt volume, and alarm tone controls. Every write waits for a device acknowledgement and fresh readback, does not retry automatically, and stops active camera media when a security command needs the HomeBase.

## 0.1.20

- Remove the unused Web Portal/WebRTC, Thing/MQTT, and experimental native-relay code paths and their dependencies.
- Replace the saved session's fast password-derived value with a version 2 `scrypt` credential verifier. The first start after upgrading requires a fresh Eufy sign-in.
- Document why live PPCS sessions still use an ephemeral RSA-1024 key: current cameras return the encrypted video key in a fixed 128-byte protocol field.

## 0.1.19

- Discover T8160/S330, T8410/T8410C, and T8213 cameras from the Mega inventory types reported by affected installations.
- Keep the type 18 HomeBase as parent metadata instead of exposing it as a camera.
- Thanks to @AbeltjeNL for patiently testing the setup and sharing the inventory log that identified the missing device types.

## 0.1.18

- Prefix every gateway support-log line with a UTC timestamp, severity, release version, process run ID, component, and event name.
- Record explicit process start, listening, stop, and fatal-error events so copied logs preserve restart boundaries.
- Report grouped Mega inventory classifications and stream-readiness fields without device names or serial numbers.
- Suppress expected readiness-probe connection noise and redact common credentials and account email addresses from gateway diagnostics.

## 0.1.17

- Show the verification-code field directly in app configuration instead of hiding it behind the optional-field control.
- Capture retained images sequentially for newly discovered cameras that have no snapshot.
- Exit cleanly after Supervisor sends `SIGTERM` instead of reporting the gateway process's signal status as app exit code 143.

## 0.1.16

- Preserve Eufy's limited pre-verification Mega session across the documented app restart so email-code submission retains its required token.
- Submit Web UI email verification through the active Mega client instead of the separate legacy web session.
- Add regression coverage for verification-required login, app restart, and successful code submission.

## 0.1.15

- Add a first-day developer guide covering the repository architecture, Mega authentication, inventory, push events, snapshots, PPCS streaming, and Home Assistant conversion.
- Add a detailed Mega platform and protocol reference with endpoint, payload, encryption, and media-flow documentation.
- Expand file-level TypeScript, Python, probe, and test documentation so maintainers can understand ownership, lifecycle, and protocol boundaries from the source.
- Add direct links to the developer documentation from the public and app READMEs.

## 0.1.14

- Add contributor, security, and repository file-map documentation.
- Document the internal `eufy_event_gateway` compatibility identifiers separately from the Eufy Mega Security branding.
- Expand source comments around the Mega, PPCS, state, storage, and Home Assistant integration boundaries.
- Clarify that a battery camera with no charge can complete the PPCS handshake without producing video.

## 0.1.13

- Rename the project, Home Assistant integration, and HACS repository to Eufy Mega Security.

## 0.1.12

- Add a gateway-owned first-party PPCS camera transport with level-2 key negotiation.
- Prove live H.264 and fresh JPEG snapshots for wired and battery camera classes before Home Assistant integration.
- Remove the obsolete Web Portal PIN and Thing-login stream configuration.

## 0.1.11

- Use the gateway's first-party Mega authentication, inventory, push, and event-image implementations.
- Register camera types 7, 8, and 10031 from the current Mega inventory.
- Migrate an existing authenticated Mega session.
- Disable unsupported live-stream actions instead of routing them through the retired legacy API.

## 0.1.10

- Use the Mega client's supported device-list request instead of an incompatible low-level payload.

## 0.1.9

- Avoid the legacy device list while operating through an authenticated Mega-only session.

## 0.1.8

- Use an authenticated Mega session for camera discovery and push notifications without requiring the failed legacy login.

## 0.1.7

- Keep CAPTCHA results inside the app web interface and show a fresh challenge when Eufy rejects an answer.

## 0.1.6

- Add an authenticated Home Assistant app web interface for completing Eufy CAPTCHA challenges.

## 0.1.5

- Download and retain event thumbnails for push-only HomeBase 3 cameras.

## 0.1.4

- Keep the app and companion integration release versions aligned.

## 0.1.3

- Keep the app and companion integration release versions aligned.

## 0.1.2

- Keep the app and companion integration release versions aligned.

## 0.1.1

- Include the companion integration's HACS brand asset in the repository release.

## 0.1.0

- Initial event-first gateway release.
- Generated private API authentication and Home Assistant discovery.
- Legacy and Mega device inventory, push detections, retained images, and on-demand P2P video.
- Independent liveness checks that keep authentication-required and temporary-disconnection states observable.
