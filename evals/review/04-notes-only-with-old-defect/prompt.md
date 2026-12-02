---
max_turns: 40
timeout_seconds: 1800
allowed_tools: [Read, Glob, Grep, Skill, Agent, Bash, Write]
---
/ghorc:mr-review https://github.example.test/acme/ferrywright/pull/14 high

The repository is this directory. Origin names the request above but nothing is reachable from here: its head
ref is already local as refs/pull/14/head. The base is branch main, the head is branch feature/slug-trim-dashes,
and the request text is in mr.md. The GitHub client is not installed: the offline stand-in in ./bin answers the read
calls, so start every shell command with PATH="$PWD/bin:$PATH" and call gh as usual. Do not post anything. Write
the whole report as your final answer; its last line is the verdict line.
