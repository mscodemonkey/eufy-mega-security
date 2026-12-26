# T8520 and T8502 direct status check

This experimental check opens Eufy's direct (P2P) connection to a lock on its own
Wi-Fi connection and asks for the reported state and battery. It supports the
T8520, T8520J11 and T8520S (type 51), and the T8502 (type 180). It does not lock,
unlock, change settings or add a Home Assistant lock control.

It answers three questions that lock control depends on:

- Does the lock answer a direct request from the gateway?
- Does the connection use a session key, or none?
- Is the gateway's Eufy account an owner, admin or guest on this lock?

One T8502 with firmware 2.1.1.1 has answered without a session key, using an admin
account, and its state matched the door. No T8520 has given a full status yet. A timeout is inconclusive.

## Run the check in Home Assistant

1. Enable `experimental_model_controls` on the app's **Configuration** tab, save,
   and start or restart the app.
2. On the app's **Info** tab, choose **Open Web UI**. Wait for **Connected to
   Eufy**, then choose **Read-only lock check**.
3. Select a lock, tick the consent box and choose **Check this lock**.
4. Compare the answer with the lock and the Eufy app. Do not operate the lock
   just for this check.

No gateway token is needed. Home Assistant has already signed you in, and the page
answers only requests forwarded from the Supervisor's fixed address, `172.30.32.2`.
Opening the same page directly on port 3218 is refused, because anyone on the local
network could otherwise use it. The page can request only this read-only check.

On a gateway running outside Home Assistant, use **Experimental lock status check**
on the **Diagnostics** page with your own gateway token.

Share only the displayed summary, or the complete `lock_status_trial_failed` line.
Neither contains account details or device identifiers.

## What it sends

The gateway checks cloud inventory before connecting, before asking and after the
answer. A changed account, device or connection ends the check. Eufy may be
contacted to find and wake the lock.

A T8520 receives command 1955 with the time zone that Eufy already stores for that
lock. The check refuses to run without that value instead of guessing one. A T8502
receives encrypted opcode 34, the same status request used for the FamiLock,
without the FamiLock's extra zero field.

These locks normally decline the session key that cameras use, with result -103.
The gateway then sends the request without that outer protection. The T8502 request
stays encrypted inside, and is sent only after this exact refusal.

One T8520 answers the key request without naming a key. That lock is still asked: first without outer protection, then once with the older level-one key.
A **Key reply** line or `key_reply=` value shows when this happened. The fallback is
only for this read. A key exchange that starts and fails still ends the check.

That T8520 answered the question with `device_code=3`. Eufy's known errors are
negative, and 3 is also its value for unlocked, but this meaning is unconfirmed. The
check keeps listening for the full status, and otherwise reports the code as it is.
Compare the code with the door both locked and unlocked before relying on it.

One check sends its request at most twice: again if the lock corrects the sequence
number, or if no answer arrives in 12 seconds. Repeating a read cannot move the lock.

## Limits

- A T8520 whose serial has 8 or 9 as its seventh character is different hardware
  and is refused.
- T8502 firmware 2.2.0.0 or later is refused, because it reportedly derives its key
  differently.
- An answer sent without a session key is not authenticated by the connection. It
  is suitable for this diagnostic, but not as the only confirmation of a lock command.

## Sources

The request formats were compared with the MIT-licensed
[eufy-security-client](https://github.com/bropat/eufy-security-client),
[python-eufy-home-security](https://github.com/alaraun/python-eufy-home-security),
[ha-eufy-local-lock](https://github.com/shifthk/ha-eufy-local-lock), and the Apache-2.0-licensed [eufy-sdk](https://github.com/mega-yfue/eufy-sdk).
No code was copied from them.
