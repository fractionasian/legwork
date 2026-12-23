# Legwork: Peter's standing rules

Loaded at the start of every session by `CLAUDE.md`. Each line ends with where it came from. If a line here conflicts with `CLAUDE.md`, stop and ask Peter which one is right.

## Product

- **Scope gate: development work needs a scope from Peter first.** It holds both of us. For anything bigger than a quick fix, investigations included, he gives three things: the goal, what done looks like, and what's out of scope. If any is missing, ask for it in one message and wait; don't fill it in for him. Once you have all three, read them back in one line and start. If the work leads outside that scope, stop and check with him before following it. A quick fix needs only one line saying what will change. In an unattended run the job's prompt is the scope: note anything outside it, and don't chase it. [Peter, 2026-12-22]
- **Know and show where everything came from.** Give each fact, figure, rule, dataset, image or sound its source, with a version or date, in the app or beside it in the code. If you don't know the source, say so; never fill the gap. [Peter, 2026-12-23]
- **Start with the simplest thing that works.** Peter adds the complexity. Touch only what was asked. [Peter, 2026-08-16; Clippy `CLAUDE.md`]

## Design

- **No dropdowns.** Show the choices as visible buttons or chips. If a list is too long for that, use a search box that shows the list as soon as it is opened. The Share and Shorten menu under the distance pill is a menu of actions, not a choice, and stays as `CLAUDE.md` has it. [Peter's standing rule; app style guide §3]
- **The shape says pick one or pick several.** Pick one is a joined bar; pick several is separate chips that show a tick when on. [Peter, 2026-10-05; app style guide §4]
- **Undo rather than "Are you sure?".** Confirm only what is destructive and hard to reverse. [App style guide §1]
- **Built for a phone.** Follow Apple's iOS guidance, with touch targets at least 44 px both ways. [App style guide §2]
- **Readable by everyone.** Text contrast at least 4.5:1, a label on every control, and no meaning carried by colour alone. Respect the reduced-motion setting. [App style guide §2]

## Security

- **This repo and its website are public.** Anything committed can be read by anyone, this page included. [Repo setting, checked 2026-12-24]
- **No secrets or personal details in the repo**, private or not. That covers keys, tokens, passwords, and anyone's email, phone, address or date of birth. [Clippy `CLAUDE.md`, Security]
- **A security check never touches the live service.** No probing, fake sign-ups or forged logins. Read the code, or run it locally. [Security reviewer's rules]
- **Check what users send on the server.** A check in the browser only helps the user; it protects nothing. [Security reviewer's rules]
- **What may be stored about people** is settled in `CLAUDE.md`, under Privacy. Read it before touching analytics, links or the Worker's database.
