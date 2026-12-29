# Lux roadmap

Our goal is an autonomous agent that finds and fixes bugs in your codebase.

- **Connect once.** Connecting a repository should start an investigation. Lux should keep looking for bugs even when nobody pushes code or opens a pull request.
- **Adapt to the codebase.** Lux should work across languages and frameworks, from a single library or app to a large monorepo. You shouldn't have to classify the project, pick a model or tell Lux where to look.
- **Show the evidence.** Each finding should explain what goes wrong, point to the code that causes it and propose a fix you can review.
- **Keep you in control.** Before a run, you should see the permissions Lux needs and what it can cost. You should be able to use the defaults, change the schedule, set spending limits or request a run.

See [how investigations work today](README.md#investigate-a-repository) and [the implementation work](https://github.com/luxagent-dev/lux/issues/1674).
