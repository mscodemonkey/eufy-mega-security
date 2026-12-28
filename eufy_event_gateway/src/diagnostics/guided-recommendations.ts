/**
 * Tracks the open product questions that the guided checks can answer.
 *
 * The gateway matches these entries against discovered models and connections.
 * The diagnostics page consumes the explanations without contacting GitHub.
 */

/** Open issues matched to the exact camera and HomeBase in the affected setup. */
export const guidedRecommendations = [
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
] as const;
