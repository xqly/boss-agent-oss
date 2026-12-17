---
status: accepted
---

# Leaders follow HQ's updates

On 2026-12-10 the Boss wrote: 「加一个功能，更新总部之后自动更新 leader，可以在设置里面打开或者关闭。默认关闭。」

After every HQ update, each Leader showed **Update** until its owner pressed it. The Boss
pressed it for every Leader, one at a time, after every HQ update (remote updates,
[ADR-0021](./0021-independent-execution-runtime.md)).

## Decisions

The Boss's answers, 2026-12-10. Every recommendation was taken.

- **One switch per User, off by default.**
  - **Update Leaders after HQ updates** sits in the User's **Settings**. It is kept in
    `hub.db`, so it follows the account to every browser.
  - It covers that User's own Leaders, because only a Leader's owner may update it
    ([ADR-0012](./0012-users-own-nodes.md)).
  - It applies whoever updated HQ: the Admin, a User with update permission, or a Secretary.
    Turning it on needs no update permission.
  - The Admin's Settings do not have it.
- **The Leaders follow HQ; this is not a one-off.**
  - While the switch is on, the User's Leaders follow every clean build HQ starts running.
    That includes builds brought by **Update HQ**, a Secretary card, or a local
    `pnpm update:services`.
  - A Leader that is offline at that moment is updated when it reconnects, if it is still behind.
- **Only builds after the switch count.**
  - Turning the switch on updates nothing. HQ keeps the build it was running then, and only
    another build moves the Leaders.
  - Turning it off stops new automatic updates. One already started finishes.
- **The shared Leader goes first.**
  - HQ's own update already brings the Leader that runs from HQ's checkout.
  - The other Leaders wait until that one reconnects on the new build. A build that cannot run
    as a Leader then goes no further.
  - With no such Leader, they go at once.
- **In parallel, and once per build.**
  - Every Leader that is behind is updated at the same time, each on its own.
  - Each is tried once per HQ build. An earlier update to that build counts, the Operator's own
    included.
  - A failure is not retried. The Operator presses **Update**, and the next build tries again.
- **Only Leaders that are behind.**
  - A Leader is updated only when its build lies behind HQ's in HQ's Git history.
  - A Leader ahead of HQ, or on other history, is left alone and nothing is sent: remote updates
    never downgrade, so the update could only fail.
  - A Leader with uncommitted files is still tried, so its owner hears that it could not follow.
- **Busy Leaders are updated too, as with Update.** The gateway restarts and the Leader is
  offline for a few seconds. The Desk switches once its interns allow.
- **Failures are sent; successes are not.**
  - A new notification category, **Leader auto-update failures**, sits under
    **Problems and notices** and is on by default.
  - It covers three cases: an automatic update that failed, one HQ could not start (for
    instance, a Leader too old for remote updates), and one whose Leader never came back on the
    new build.
  - Offline is not a failure. Manual updates still send nothing.
- **What the Operator sees.**
  - **Update HQ**'s confirmation names the Leaders that will follow. The Admin sees only a count.
  - The Leaders view shows an automatic update like any other, with no mark of its own.
  - Help has one line on the rules. The page itself explains nothing.
- **The Secretary.**
  - It reads the switch (`read_account hq`). It flips it at once when asked
    (`leaders.auto_update`), in its window and in a chat, since turning it on updates nothing.
  - While the switch is on, it proposes no `leader.update` for Leaders that follow.

Found along the way and fixed in the same change:

- **Idle wording.** Both update confirmations said the interns must be idle. Neither update has
  required that since 2026-12-08 (ADR-0021).
- **Old failures.** A Leader that matches HQ no longer shows an older job's failure.
- **Stuck jobs.** An `unconfirmed` job whose Leader reconnected on another build never settled,
  and it blocked every later update of that Leader. It now ends as failed, with
  `nodeUpdate.otherBuild`.

## How it holds

- **The switch.** `users.auto_update_since` (`hub.db` v20) is null while the switch is off.
  Otherwise it holds the HQ build commit from the moment it was turned on, or is empty when that
  commit was unknown. Turning the switch on again keeps the stored commit.
- **The follower.** `LeaderFollow` (`packages/hub/src/leader-follow.ts`) checks every five seconds.
  - It does nothing while HQ's build is unknown or dirty, or while HQ's own update is active.
  - It skips a User whose switch holds HQ's current build.
  - It starts each update as the Leader's owner, through `startNodeUpdate`: the code behind the
    Leaders view's **Update**, with all the same refusals. The job is marked `auto`.
- **Once per build.** `nodes.auto_update_build` records the HQ build last tried on each Leader.
  It is written before the update is asked for, so a build is tried once even across HQ
  restarts. If the request did not reach the Leader, because the Leader went offline or HQ began
  updating itself, the record is cleared and the update is tried again.
- **The shared Leader** is the one whose token hash the last HQ update check or job named
  (`HubSelfUpdate.sharedLeaderToken`). It is never sent an update. The others wait for its hello
  on the new build.
- **"Behind"** means `git merge-base --is-ancestor` in HQ's checkout. That checkout holds every
  commit HQ can be updated to.
- **Failures.**
  - A failure is a `notice` with the key `notice.autoUpdateFailed`, placed in the owner's feed
    under the Leader's name. Activity and every HQ-hosted channel receive it.
  - `notificationCategory` gives that key the category `auto_update`, so the gate every channel
    already applies honours the switch.
  - An automatic job is reported once (`reported`): when it fails, or a minute after it is left
    unconfirmed.

## Verification

`packages/hub/src/leader-follow.test.ts` runs a real HQ with fake Leaders over a Git history. It
checks that:

- only a following User's Leaders behind HQ get an update, and only once;
- a failure is reported once and never retried;
- nothing moves on the switch's own build, during HQ's update, or before the shared Leader runs
  the build;
- Leaders ahead or on other history are left alone, one too old is reported, and an offline one is
  updated when it is back;
- the settings route refuses the Admin, and the check names who follows.

`updates.test.ts` covers the stuck job; the rest is checked by hand.
