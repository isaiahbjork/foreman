# foreman

Run Claude Code agents as a team: one brief and one git worktree per worker, guardrails as code, a ledger of every tool call, a judge before any pull request, and evals in CI. TypeScript on the Claude Agent SDK.

```sh
git clone https://github.com/isaiahbjork/foreman && cd foreman && npm install
npm run sample     # three briefs in parallel, the judge, a rejected branch fixed from its report, the eval
```

`npm run sample` uses the test double in [`scripted/`](scripted): hand-written tool calls, not a model, run through the same policy, ledger, worktrees and judge as a Claude worker.

MIT license. Built by [Isaiah Bjorklund](https://isaiahbjork.com).
