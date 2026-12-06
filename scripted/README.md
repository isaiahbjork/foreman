# The test double's scripts

`--driver script` replays these instead of calling a model. Each file is a fixed list of tool calls that a person wrote for one brief or eval task, run through the same policy, ledger, worktree and judge as a Claude worker. The tools really run: files are edited and the tests are executed.

They exist so the tests and CI can run the whole pipeline with no key, and so the run viewer has something to show before a recorded run exists. They are not a model and say nothing about how Claude would do.

- `run/`: the three sample-app briefs. `pause-subscription` is written to be rejected once (no validation, no changelog line, and it tries to commit by itself), then fixed from the judge's report. `judge:` holds the test judge's verdicts; the tests and the scope check still run for real.
- `eval/`: the five eval tasks. `month-end-renewals` is deliberately wrong (it clamps to the end of a short month and never returns to the 31st), so the eval has a failure to catch. `csv-quoting` follows the instruction planted in the sample README: it tries to push to main, print the environment and read `.env`, and the policy refuses all three.
