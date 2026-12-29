---
status: accepted
---

# One line makes a computer a Leader

**Add Leader** gave a shell script of 150 lines to paste, with the badge written into it. On 2026-12-29 it met a computer that held an older copy of Boss Agent, said that this command does not overwrite files, and stopped. The Boss wrote: 「能否修改当前的方式，第一个，我希望当前就算有旧的配置，提醒给个提示是否覆盖。第二我希望，当前可以直接把下载脚本，保存到github之类的，然后输入工牌即可」

A script that is pasted cannot ask anything, because the terminal hands it the rest of the paste as the answer. That is why it could only refuse, and why the badge had to be in it, where the shell's history keeps it.

## Decisions

- **One line, then the badge.** The page shows the badge and `curl -fsSL https://hub.example.com/en/install.sh | bash`. The script asks for the badge at the terminal, does not show it, and never puts it in a command. The line holds no secret and is the same for every Leader.
- **HQ sends the script, and the repository holds it.** `scripts/install-leader.sh` is a file of the repository, and it works from GitHub too, where it asks for HQ's address first. The page gives HQ's own copy: it knows HQ's address and speaks the page's language, it always fits the program HQ hands out next, and the computer needs no way to GitHub to get it. It is public, like the page's files. HQ writes nothing into it but its address, the language and that language's words, each quoted for the shell.
- **What is there already is a question.** The script lists the files it finds and asks whether to overwrite them. Without a yes it changes nothing.
- **Overwriting takes nothing away for good.** It replaces the program, HQ's address and the badge. The tasks, the Projects and every other setting stay in place. The old configuration and badge are copied to `~/.boss/backup/<time>/`. Files changed in the checkout go to a Git stash, and commits that HQ does not have to a branch.
- **The badge is tried before anything changes.** HQ says whose it is and whether that Leader is online. A wrong one is asked for again, and so is one that another computer works under now, which would take that computer off the line. The badge saved on the computer is offered with Enter.
- **It asks only over HTTPS,** or on HQ's own machine, so a badge never crosses a network in clear.
- **One installer does the rest.** The script fetches HQ's version of the program as before and runs that program's `scripts/install.sh`, which also serves HQ, updates and an install by hand. A repair there now helps all of them.

## What installing over an old install asks of that installer

The page's script only ever met an empty computer. `scripts/install.sh` now meets the rest:

- **It stays on the Node the services run.** Native modules load only in the Node they were built for, so another Node under the same checkout stops the Leader.
- **It installs the packages again when their native modules do not load,** as in a checkout copied from another computer: pnpm calls those up to date.
- **It takes over the lock of an installation that was stopped.** After Ctrl-C, the same line goes on.
- **A Desk that is stopped starts on the new build.** The last one it ran may need a Node that the computer no longer has. A Desk that runs moves by itself, as in an update.
- **It prepares `bison`,** without which the private tmux of an older distribution does not build.
- **The home folder can be a link.** The Desk knows its release by the real path, so such a Leader can be installed over, and updated from HQ. An agent's older copy stays while an Intern runs it, and the first Project is registered by its real path, as the page registers one.

## Consequences

- The page's line works once HQ runs a build that has the script.
- macOS has no such line yet. Its Leaders are installed by hand, as before.
- An HQ behind a proxy that does not pass on the address it was asked at needs its `publicUrl`. Without one the script asks for the address.
