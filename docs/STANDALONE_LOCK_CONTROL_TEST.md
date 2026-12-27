# Standalone lock control

This experimental option can lock and unlock a T8520,
T8520J11 or T8520S (type 51), or a T8502 (type 180) with firmware earlier than
2.2.0.0. **It moves a real bolt.**

One T8520 and one T8502 (firmware 2.1.1.1) have locked and unlocked with both the test
page and the Home Assistant lock. A T8520 command took 6 to 10 seconds to confirm, and
a T8502 command took about 12 seconds.

## Before you start

- Complete the [direct status check](STANDALONE_LOCK_STATUS_TEST.md) in both positions.
- Keep the door open, stand next to it and have a key that works.
- Turn on `experimental_model_controls` and `experimental_lock_control`. Turn the
  second one off to remove every lock and unlock button.

## Test it from the app

1. Open the app's **Web UI**, then **Read-only lock check**.
2. Select the lock and tick the box that says the door is open and you have a key.
3. Choose **Lock now** or **Unlock now**, and watch the bolt.
4. If the lock uses auto-lock, test **Unlock now** first and **Lock now** soon after.
   Auto-lock can otherwise make a lock command look confirmed.
5. Compare the result with the bolt. "Not confirmed" means that the bolt may or may
   not have moved.

## Use the Home Assistant lock

The matching version of the integration adds a lock entity to each supported lock
when the signed-in Eufy account is an owner or admin. The **Reported lock state**
sensor stays. Commands to two locks run one after the other.

The entity changes only to a state that the lock itself reported:

- If the lock refuses a command and does not move, Home Assistant shows an error and
  keeps the last state.
- If the result is uncertain, Home Assistant shows an error and the lock is
  unavailable until the gateway's next update, usually within a minute.
- A second command to the same lock waits up to ten seconds before it starts.

An automation can rely on this: the lock action succeeds only after the lock itself
reports the requested state. Otherwise the action fails, and the automation stops
there unless that step sets `continue_on_error`.

Between commands the state comes from Eufy's cloud, which can lag by about two
minutes. A notification from the lock makes the gateway check the cloud sooner.

## What it does

The gateway checks that the signed-in Eufy account is an owner or admin of the lock.
Your profile name on that lock goes with the command, because the lock's history shows who used it. If Eufy sends no name, the gateway uses the part of its sign-in email before the @.
It reads the lock first, and sends nothing if the lock is already in that state or its
state is unknown. It sends one command, then reads the lock again. The log line `lock_command_trial`
records how many milliseconds each step had taken. Only that later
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
