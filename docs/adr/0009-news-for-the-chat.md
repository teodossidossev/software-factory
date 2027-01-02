---
status: accepted
date: 2027-01-02
---

# The factory tells the coordinating chat what is new

The coordinating chat is the user's way to talk with the factory. On 2027-01-01 the user said what it has to
be: an intelligent interface between them and the factory. Every operational activity that it repeats is a
function that the factory may still lack.

An audit of the same day looked at 8,803 commands and reads of the chat in five days. Checking plans, writing
documents and freeing stopped jobs had fallen from day to day. Following the work had not. The factory has
nothing that the chat can ask “what is new”, so scripts of the chat looked into the factory's folders every 15
seconds. One of them did not know of tickets that the user writes on the dashboard, and such a ticket waited
for 27 hours. The user agreed to the command below on 2027-01-02.

## Decision

- **The chat asks the factory what is new since it asked last, and the factory remembers what it has told.**
  One chat coordinates at a time, so there is one memory.
- **News is what holds now and was not told yet.** It is no log of events. A stop that the factory or the user
  settled before the chat asked is not told any more.
- **Four things are news:**
  - a ticket has landed;
  - nobody works on a job: it is stopped, paused, waiting for a limit, a question or a review, or it has ended
    without a landing. A job with which the factory goes on by itself, because it lands it or has paused it for
    an update, is not among them;
  - a plan does not go on by itself: a person has to decide something, its start or its check failed, or its
    check has ended and the plan revision does not take it further. A failed check is told even when the factory
    tries it again;
  - a ticket still has the mark of a new ticket and waits for the coordinator's text.
- **Rather twice than never.** Where the factory cannot tell whether it has told something, it tells it again.
  The same holds after a record that it could not read for a while. Something is told when the factory has
  given its answer to the command. An answer that gets lost after that stands in “everything that holds now”.
- **The chat can also ask for everything that holds now.** So can another coordinator that takes over.
- **The command gives no order and decides nothing.** What the chat may do by itself, and what it asks the user,
  stays as it is.

## Consequences

- The chat needs no script of its own that reads the factory's folders to follow the work.
- The questions to the user, the status and the request for a status stay with their own commands.
- The page shows none of this: the Board already says what waits for the user.
