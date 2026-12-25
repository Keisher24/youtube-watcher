// Notes for the sample video, prepared in advance for `npm run demo`. The demo shows them as they are and asks no AI.
export const LABEL = '> **Demo.** These notes were prepared in advance. No AI was used for this run.';

export const NOTES = {
  Summary: `Keep three copies of what matters, on two kinds of storage, with one copy somewhere else [00:05]. Then test that you can get the files back [01:08].

- **Three copies** [00:14]: the file you work on, plus two backups. With one backup, a single bad drive can still take everything [00:25].
- **Two kinds of storage** [00:32]: an external drive is fast and cheap, but it can be dropped. A cloud service survives that, but restores more slowly [00:42].
- **One copy elsewhere** [00:50]: a fire or a thief reaches everything in the same place. A cloud copy counts [01:01].
- **Syncing is not a backup** [01:28]: a deleted photo disappears everywhere.`,
  'Teach me': `**The idea:** each number protects against a different accident.

| Number | What it protects against | Time |
|---|---|---|
| 3 copies | One drive failing | [00:14] |
| 2 kinds of storage | One kind of damage, such as a fall | [00:32] |
| 1 copy elsewhere | Fire, theft or flood | [00:50] |

**Backup and sync are different.** Sync makes every place match, so mistakes spread too [01:32]. A backup keeps older versions you can go back to [01:38].

### Practice questions

1. You have your laptop and one external drive in the same bag. Which numbers are missing?
2. Why does a synced folder not count as a backup?

### Answers

1. The third copy, the second kind of storage for backups, and the copy elsewhere.
2. Deleting a file in one place deletes it in all of them [01:32].`,
  Playbook: `### 1. Make the first backup

Plug in a drive you already own and turn on automatic backups [01:44]. Automatic matters, because a plan you must remember will be forgotten [01:49].

<!--frame:7-->
The checklist from the video [01:44].

### 2. Add a copy somewhere else

Set up a cloud copy this weekend [01:56]. A drive at a friend's house also counts [01:01].

### 3. Test it every month

Restore one folder to a new place and open a few files [01:12]. The video suggests the first Sunday of each month [01:23].

<!--frame:5-->
The example test: 412 files restored, 0 missing, 6 minutes. These numbers are only on the slide [01:08].

**Done when:** you have restored a folder from each backup.`,
  'Agent skill': `This skill checks a person's backups against the 3-2-1 rule.

\`\`\`\`skill
---
name: backup-check
description: Check a person's backups against the 3-2-1 rule and say what is missing.
---

# Backup check

1. Ask where the original files are and where each copy is kept.
2. Count the copies, the kinds of storage, and the copies kept in another place.
3. Say which of the three numbers is not met, and suggest the cheapest fix.
4. Remind the person that a synced folder is not a backup.
5. Ask when they last restored a file. If never, help them test one folder.
\`\`\`\``,
  'Podcast notes': `There is one speaker, who gives advice and no sources.

- **Why people start late** [00:00]: most think about backups on the day a computer stops working.
- **The rule** [00:05]: three copies, two kinds of storage, one copy elsewhere.
- **Personal experience** [01:19]: the speaker shows the result of their own last test.
- **Open question:** how many older versions to keep [01:38].`,
  Trading: 'The video is about backing up files. It has no market, entry, stop or target, so every trading rule is unspecified.'
};
