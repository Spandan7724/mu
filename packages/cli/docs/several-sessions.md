# Several sessions

`mu agents` runs several coding sessions for the current workspace and shows them in one dashboard. Each session runs in its own background process, so it keeps working after you close the dashboard.

```sh
mu agents
```

Select a session to open it in the normal conversation view. Stopping or removing a session in the dashboard ends its process but keeps its session file, so it stays in `/resume`.

To stop the background process that manages the sessions:

```sh
mu agents stop
```

## Sessions share the workspace

All sessions in `mu agents` work on the same files. Mu keeps its own checkpoints consistent, but one session can still see and overwrite another session's changes. Give each session separate work, or tell them how to coordinate.

## Limitations

Messages in `mu agents` can't include images.
