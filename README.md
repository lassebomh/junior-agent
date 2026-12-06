# junior

A fast, few-round-trip coding agent (gpt-oss-120b via OpenRouter).

```sh
junior [-p PATCH] [-c "check command"]... [-r max-round-trips] [-v] "task"
```

Finishes only once every `-c` check passes. Exits 0 on success, 1 on failure.

Runs inside `box`; `-p` is passed through, saving its writes as a patch. With `-p`, the model also gets a `show_patch` tool to see its changes so far, and a `revert` tool to undo its changes to some files.

`box [-p PATCH] -- COMMAND` runs a command in a read-only sandbox, optionally saving its writes as a patch.
