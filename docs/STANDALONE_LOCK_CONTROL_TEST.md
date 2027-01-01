# Standalone lock control

**No lock can use this option yet.** The gateway contains lock and unlock support for
the T8520, T8520J11 and T8520S (type 51), and the T8502 (type 180) with firmware
earlier than 2.2.0.0. It stays off, and no lock entity appears, because EMS cannot
prove that an answer really came from the lock.

## Why it stays off

Home Assistant may report success only after a fresh, authenticated reading from the
same lock shows the requested state. Neither tested lock can supply one:

- Both decline the session key that would authenticate the connection.
- A T8520 then answers in clear.
- A T8502 encrypts its answer, but under a key built from values that are sent in
  clear on the same connection.

During development, one T8520 and one T8502 (firmware 2.1.1.1) locked and unlocked
from Home Assistant, and every reading matched the bolt. That shows that the commands
work. It does not show that a reading could not be forged.

The reviewed list of lock formats with authenticated readings is
`AUTHENTICATED_LOCK_FORMATS`, in `src/provider/standalone-lock-status.ts`. It is empty.
Before adding one, show on hardware that its command and its status work under the
session key, and that a status answer belongs to its own request.

Eufy's cloud inventory arrives over EMS's authenticated connection to Eufy, and each
of its values can carry an `update_time`. It cannot confirm a command yet. The
[eufy-sdk source](https://github.com/mega-yfue/eufy-sdk/blob/main/src/core/types.ts)
describes that time as when Eufy's server last wrote the value, and says that devices
upload their values periodically. If so, an old state that is uploaded again would
look new. Nobody has checked this on a T8520 or T8502. EMS uses the time only to
choose which state to display.

A T8520 status answer carries no time and does not name the request it answers. It
therefore could not confirm a command even with a session key. A T8502 repeats the
unique time of the request.

## Rules once a lock qualifies

- `experimental_model_controls` and `experimental_lock_control` must both be on.
- The signed-in Eufy account must be the lock's owner. Admins and guests are refused.
- The gateway reads the lock first. It sends nothing if that reading would not count
  as proof, is unknown or already shows the requested state.
- After one command it reads the lock again. The action succeeds only if that reading
  is proof that the lock reached the requested state.
- Proof names the same lock and the requested state, is available and authenticated,
  and carries a time strictly later than the command. Times are whole seconds, so the
  same second is not later. A missing time is never replaced by the time EMS received
  the reading, and a time later than that receipt is refused.
- Each request of a command waits until the gateway's clock reaches the time that the
  request carries. This can add up to a second before each one.
- The gateway sends the proof with its answer. Home Assistant checks it again and
  shows an error if any part is missing or wrong. Both of its times must also fall
  between sending this request and receiving its reply.
- That last check compares the gateway's clock with Home Assistant's. On one computer
  they are the same. On separate computers, keep both set by a time server. If the
  gateway's clock is ahead, even by a second, or behind by more than the wait before
  its proof starts, a command that worked is reported as uncertain. There is no
  allowance for a difference, because it would also admit earlier or future proof.
- If the lock refuses the command, the action fails, even if auto-lock or a person
  then brings the lock to the requested state.
- If the lock refuses and the readings before and after match, Home Assistant keeps the
  last state.
- Home Assistant accepts a reply only for the lock, model and state that it requested.
  The model it already knows decides which checks apply.
- If the result is uncertain, Home Assistant shows an error, and the lock is
  unavailable. The gateway keeps it unknown until the lock is read again, Eufy's cloud
  has a value stamped later, or three minutes have passed. An older cloud value does
  not end this sooner. Home Assistant also ignores any reading that is not strictly
  newer than the last one before the command, by the gateway's clock, or that is dated
  in the future. The same applies after a cancelled command.
- Home Assistant never replaces a lock reading with an older one, whichever way it
  arrives. A reading that the gateway has withdrawn does not come back either. A removed
  lock stays removed, and one that loses control stays without it.
- Commands to two locks run one after the other. A second command to the same lock
  waits up to ten seconds before it starts.

A command is never repeated because of silence. It is sent a second time only if the
lock rejects its sequence number with result -151, which means that it did not act, and
then states the number that it expects.

The account's profile name on that lock goes with the command, because the lock's
history shows who used it. If Eufy sends no name, the gateway uses the part of its
sign-in email before the @.

The two models use different commands with opposite values. A T8520 locks with 1, under
a new key sealed for the public key that Eufy publishes for that lock. A T8502 locks
with 0, inside the same encrypted frame as its status check. A T8502 answers when it
accepts a command, so the gateway reads it up to five times while the bolt moves.

The app's own web page can only check a lock. It cannot lock or unlock, because it
does not know whether the person using it may operate that lock.

## Sources

The command was compared with the MIT-licensed
[eufy-security-client](https://github.com/bropat/eufy-security-client) and the
Apache-2.0-licensed [eufy-sdk](https://github.com/mega-yfue/eufy-sdk), which reports
[success on a T8520N](https://github.com/mega-yfue/eufy-sdk/issues/244). Both projects
build the T8502 command in the same way. No code was
copied from them.
