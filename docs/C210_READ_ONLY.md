# Experimental C210 reported state

The standalone **Smart Lock C210 T8502, type 180** can show a **Reported lock
state** binary sensor and battery sensor in Home Assistant. Enable
**Experimental model controls** in the app options to try it.

The sensors use values already supplied by Eufy's cloud inventory. Inventory can
lag behind the physical lock, and the observation time is when the gateway
received the value. A missing lock state remains unknown. A reading becomes
unavailable after six minutes without a successful inventory update. Use the
Eufy app or check the physical lock when you need to verify the current state.

The profile is read-only. To test it, compare the sensors with the lock's
existing state and battery level in the Eufy app during ordinary use. Report
whether they match. Hardware confirmation is pending.
