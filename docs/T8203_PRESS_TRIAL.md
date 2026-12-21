# Experimental T8203 doorbell presses

The standalone Video Doorbell S330 Wired **T8203, device type 93** can appear in
Home Assistant with a doorbell press sensor when **Experimental model controls**
is enabled and a gateway API token is configured. The owner can use the
trial. A guest account can also use it when Eufy lists the doorbell under that
account's current guest membership. You can leave your account sharing as it is.

The sensor uses incoming Eufy notifications from the selected doorbell. The
trial only publishes press events. If the guest membership is no longer
available, the sensor becomes unavailable.
Live video, snapshots and doorbell settings still need separate support.

A guest account user confirmed in [issue #1024](https://github.com/mscodemonkey/eufy-mega-security/issues/1024)
that v0.1.310 showed the Doorbell press sensor and that it registered a ring.
To test your setup, ring the doorbell once and check whether Home Assistant
shows a press. Keep pictures, account details and device identifiers private.
