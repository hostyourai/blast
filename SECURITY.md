# Security

Please report a security problem in blast privately, not in a public issue.

Where to send it, what to include and what happens next is on
https://hostyourai.com/security/disclosure (the same contact is in
https://hostyourai.com/.well-known/security.txt). Reports about this command
line, the Blast installer and the HostYourAI router are all welcome there.

It helps to include:

- the blast version (`blast --version`) and your system;
- the steps that show the problem;
- what you expected and what happened.

Never send a real key. If a key was exposed, revoke it first on the key page
of your router (https://hostyourai.com/app/api-keys for HostYourAI).

Fixes ship as a new release. Only the latest release is supported; `blast
update` brings it, and what changed is in `CHANGELOG.md`.
