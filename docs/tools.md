# Tools

LaBunbun Code reads files, changes files, and runs commands. The model calls these tools to do the work.

| Tool | Purpose |
|------|---------|
| `Bash` | Run a command. It also runs a command in the background. |
| `BashOutput` | Read the output of a background command. |
| `KillBash` | Stop a background command. |
| `Read` | Read a file. |
| `Write` | Write a new file. |
| `Edit` | Replace exact text in a file. The tool shows a diff first. |
| `Grep` | Search file content with a regular expression. |
| `Glob` | Find files with a name pattern. |
| `LS` | List the content of a directory. |
| `Digest` | Print the SHA-256 hash of the content of each named file. |
| `InspectSqlite` | Report the structure and sample rows of a SQLite database file. |
| `InspectArtifact` | Report the entries of a zip-family archive or an Electron ASAR without unpacking it. |
| `InspectBinary` | Report the format and structure of an executable or object file, and its embedded metadata (Go build info, Rust dependencies, Electron fuses, .NET managed metadata, including method call and field summaries). |
| `InspectSourceMap` | Report what a source map file holds, and whether its VLQ mappings decode. |
| `CompareArtifacts` | Compare two files, directories, zip-family archives, or ASAR archives by path and SHA-256 content, and list the differences. |
| `InspectWebCapture` | Report the records of an offline HAR 1.2 or Fiddler SAZ capture, with metadata and body hashes and no secret values. |
| `WebFetch` | Get one page from the network. |
| `WebSearch` | Search the network. |
| `TaskCreate` | Make a task. A task can name the tasks that block it. |
| `TaskList` | List the tasks. |
| `TaskGet` | Read one task. |
| `TaskUpdate` | Change the status, the owner, or the blockers of a task. |
| `Task` | Start a subagent. Pass `isolation: "worktree"` to run it in a detached git worktree. |
| `SendMessage` | Send a message to a subagent. |
| `TaskStop` | Stop a subagent. |

The agent runs the tools in parallel when the tools are safe to run in parallel. A tool starts as soon as its arguments arrive.
