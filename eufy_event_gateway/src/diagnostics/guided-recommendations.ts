/**
 * Tracks the open product questions that the guided checks can answer.
 *
 * The gateway matches these entries against discovered models and connections.
 * The diagnostics page consumes the explanations without contacting GitHub.
 */

/** Open issues matched to the exact camera and HomeBase in the affected setup. */
export const guidedRecommendations = [
  {
    issue: 719,
    camera: "T8170",
    deviceType: 48,
    homeBase: "T8030",
    homeBaseType: 18,
    title: "Check SoloCam S340 view metadata",
    purpose: "Check whether EMS received usable view-mode and sensor information for this camera. The report uses the last device list. You can leave your account and camera settings as they are.",
  },
  {
    issue: 878,
    camera: "T8210",
    homeBase: "T8030",
    title: "Check doorbell picture startup",
    purpose: "Some T8210 doorbells on HomeBase 3 take a long time to show a live picture. Tell us whether a picture appears. EMS will record how long the preview took.",
  },
  {
    issue: 1039,
    camera: "T8171",
    homeBase: "T8030",
    title: "Check whether live video shows a picture",
    purpose: "A T8171 on HomeBase 3 can start streaming while the screen stays blank. Play the short preview and tell us whether a picture is visible.",
  },
  {
    issue: 1181,
    camera: "T8160-C",
    homeBase: "T8030",
    title: "Check for a video gap in Home Assistant",
    purpose: "Check whether video freezes or disappears after the first live picture and whether audio continues during the gap.",
  },
  {
    issue: 839,
    camera: "T8180",
    deviceType: 315,
    homeBase: "T8030",
    purpose: "Check the last motion setting EMS received. You can also report whether your shared account can play a recording or change the setting in the Eufy app.",
    title: "Check E50 recording and motion access",
  },
  {
    issue: 635,
    camera: "T8E00",
    deviceType: 301,
    homeBase: "T9000",
    homeBaseType: 27,
    title: "Check pan and tilt on HomeBase S1",
    purpose: "Use the existing EMS account and the usual live view in Home Assistant. Report whether that account owns both devices and whether the live picture appears.",
  },
] as const;
