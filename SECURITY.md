# Reporting a security issue

Keep sensitive reports private. If the repository offers private vulnerability reporting, use its Security tab. If that option is unavailable, ask the maintainer for a private channel without disclosing the issue. No response time or supported release window is promised.

Include the version, platform, impact and a minimal reproduction on a disposable project. Remove keys, environment dumps, machine names, local paths and project content. Keep the original evidence under your own access controls.

## Operating assumptions

Use trusted local callers, protected program and project directories, and a known command digest. A digest covers the command file. Interpreters, scripts and input files can change separately. Review them before launch. Give each MCP process only the identity and filesystem access it needs. Keep stdio private. A remote desktop client can act with the host user's permissions.

A missing reply may follow a committed operation. Preserve its ID, stop new launches on that resource and reconcile with the original runner. See [recovery](ADMIN_GUIDE.md#recover-a-project).
