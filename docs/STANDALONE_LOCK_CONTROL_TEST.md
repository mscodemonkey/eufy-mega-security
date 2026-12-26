# Standalone lock and unlock test

This experimental test can send one lock or unlock command to a standalone T8520,
T8520J11 or T8520S (type 51), or to a T8502 (type 180) with firmware earlier than
2.2.0.0. **It moves a real bolt.** It does not add a lock control to Home Assistant.

One T8520 has locked and unlocked with this test. The T8502 command has not been
confirmed on hardware.

## Before you start

- Complete the [direct status check](STANDALONE_LOCK_STATUS_TEST.md) in both positions.
- Keep the door open, stand next to it and have a key that works.
- Turn on `experimental_model_controls` and `experimental_lock_control`. Turn the
  second one off again when you finish.

## Run it in Home Assistant

1. Open the app's **Web UI**, then **Read-only lock check**.
2. Select the lock and tick the box that says the door is open and you have a key.
3. Choose **Lock now** or **Unlock now**, and watch the bolt.
4. If the lock uses auto-lock, test **Unlock now** first and **Lock now** soon after.
   Auto-lock can otherwise make a lock command look confirmed.
5. Compare the result with the bolt. "Not confirmed" means that the bolt may or may
   not have moved.

## What it does

The gateway checks that the signed-in Eufy account is an owner or admin of the lock.
Your profile name on that lock goes with the command, because the lock's history shows who used it. If Eufy sends no name, the gateway uses the part of its sign-in email before the @.
It reads the lock first, and sends nothing if the lock is already in that state or its
state is unknown. It sends one command, then reads the lock again. Only that later
reading can produce "Confirmed".

A command is never repeated because of silence. It is sent a second time only if the
lock rejects its sequence number with result -151, which means that it did not act, and
then states the number that it expects.

The two models use different commands with opposite values. A T8520 locks with 1, under
a new key sealed for the public key that Eufy publishes for that lock. A T8502 locks
with 0, inside the same encrypted frame as its status check. A T8502 answers when it
accepts a command, so the gateway reads it up to five times while the bolt moves.

The page works only through Home Assistant. Other people who can open this app's
page can also use the buttons while the option is on.

## Sources

The command was compared with the MIT-licensed
[eufy-security-client](https://github.com/bropat/eufy-security-client) and the
Apache-2.0-licensed [eufy-sdk](https://github.com/mega-yfue/eufy-sdk), which reports
[success on a T8520N](https://github.com/mega-yfue/eufy-sdk/issues/244). Both projects
build the T8502 command in the same way. No code was
copied from them.
