# Changelog

Every production release of Stockroom Sales. Newest first. Versions follow semver (see RELEASE.md).

## Unreleased

## 1.18.0 (2026-12-02)

First production release (step 18).

- Separate **staging** and **production** environments, each with its own sign-in database, Neon databases, cache, queues, report Workflow and secrets.
- `/health` names the environment and the Worker version that answered.
- The eval-only sign-in is switched off in production (always 404), and has a second eval company on staging for the cross-tenant check.
- Releases go out gradually (10% canary, then 100%), with an automatic rollback if the new version fails its checks.
- The first CI release to production rolled itself back: its first check ran before the 10% split had reached Cloudflare's network. The release script now waits up to 2 minutes for the new version to be reachable before judging it.
- Everything from steps 1 to 17: 31 tools, 4 widgets, 2 skills, Tasks and Events.
