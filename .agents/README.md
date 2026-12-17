# Memory Bank — chatgpt2api-cf

- `memory.md` — persistent knowledge. Append `## <date> — <topic>` entries; keep decisions and gotchas; never silently delete prior entries. Supersede a wrong entry by appending a newer one.
- `state.md` — always-current status. Rewrite with: Goal, Today's progress, Blockers, Next actions. Update it last, after code and docs land.
- Root `AGENTS.md` — stable repo guidance for every tool. Re-read at session start.

Maintenance: before substantive work read `state.md` then `memory.md`. After a large successful task (feature, multi-file change, root-cause fix, migration, contract decision) run the sync skill to update these files. Skip typos, version bumps, one-line tweaks.
