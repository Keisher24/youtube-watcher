# Contributing to YT Watcher

Contributions are welcome. The upstream repository is maintained by @Keisher24, who decides which changes are accepted.

## Propose a change

1. Fork this repository into your own GitHub account.
2. Create a feature branch in your fork.
3. Make a focused change. Run `npm test` and, for native Mac changes, `npm run build:mac`.
4. Open a pull request targeting `Keisher24/youtube-watcher:main`.
5. Explain the behavior change and how you tested it. Wait for @Keisher24 to review and accept it.

The CODEOWNERS file assigns all repository files, including workflows and ownership configuration, to @Keisher24. The main branch requires a pull request and code-owner approval for contributor changes. New changes dismiss previous approvals. Only the repository owner currently has administrative access.

You do not need write access to this repository to contribute from a fork. Do not request admin access just to submit a change. The owner can use the configured pull-request bypass to merge their own pull requests, because GitHub does not permit approving your own PR.

Do not include API keys, credentials, watch configuration files, downloaded videos, transcripts, generated personal outputs, or runtime data. Do not run workflows from untrusted forks without reviewing the workflow and proposed code first.

Making this repository public does not automatically grant an open-source license. Respect any applicable license terms and third-party notices when using or redistributing the code.
