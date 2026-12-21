# Experimental S340 manual light

This trial covers the exact SoloCam S340 T8170, type 48, on direct Wi-Fi or attached to HomeBase 3 T8030, type 18. The standalone test uses the camera's own connection on channel zero. HomeBase 3 uses the reported child channel. Physical light behaviour, the requested timer and restoration remain unconfirmed.

The EMS account must own the camera and any attached HomeBase. Enable gateway API authentication and Experimental model controls. On the Home Assistant device page, show disabled entities and enable Turn camera light on (experimental) and Turn camera light off (experimental). Enabling a button sends nothing.

Wait until the camera's views and recordings have finished. On HomeBase 3, wait for other activity on the same station too. Note the light's starting state in the Eufy app. Try one watched press for the opposite state, then restore the starting state with the other button. The request asks for a 60-second manual-light interval. Keep watching and restore the original state yourself if necessary, since automatic switch-off is still unconfirmed.

The gateway reserves the camera connection or HomeBase and checks ownership before sending one command. It waits for a receipt and closes its connection. Confirm the result by watching the lamp. The action leaves the camera's motion lighting settings alone.

Report whether the light changed, whether the timer behaved as expected and whether the original state was restored. On failure, send only the complete `model_control_trial_failed` line. Do not change accounts or send a raw capture for this trial.
