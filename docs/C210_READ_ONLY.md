# Experimental C210 reported state

The standalone **Smart Lock C210 T8502, type 180** can show a **Reported lock
state** binary sensor and battery sensor in Home Assistant. Enable
**Experimental model controls** in the app options to try it.

The sensors use values already supplied by Eufy's cloud inventory. Inventory can
lag behind the physical lock, and the observation time is when the gateway
received the value. A missing lock state remains unknown. A reading becomes
unavailable after six minutes without a successful inventory update. Use the
Eufy app or check the physical lock when you need to verify the current state.

The profile is read-only. [Experimental lock control](STANDALONE_LOCK_CONTROL_TEST.md)
does not change that yet. A T8502 user confirmed that both sensors matched the
Eufy app during ordinary use. The reported state took up to two minutes to
reflect a change on that setup. [Confirmation in #1026](https://github.com/mscodemonkey/eufy-mega-security/issues/1026)

Diagnostics has a separate, manually started
[direct status check](STANDALONE_LOCK_STATUS_TEST.md) for this lock.
