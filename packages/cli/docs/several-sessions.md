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

After an update, `mu agents` may ask you to run this command, because the process was started by the earlier version. Running sessions stop, and you can continue them from the dashboard.

## Permissions

`mu agents --permission-mode <mode>` or `mu agents --allow-all` sets the [permission mode](permissions.md) for the sessions you start. If you change the mode inside a session, that session keeps your choice.

## Sessions share the workspace

All sessions in `mu agents` work on the same files. Mu keeps its own checkpoints consistent, but one session can still see and overwrite another session's changes. Give each session separate work, or tell them how to coordinate.

## Images

Drop image files into the dashboard or an open conversation, or press Ctrl+V or Alt+V to paste an image from the clipboard. Wait for the image marker to appear before sending. Delete a marker to remove its attachment. A message can include up to 20 images. Large previews may be omitted from the dashboard while the worker keeps the image in the session.

## Browser sessions

Use `mu agents --profile browser --headless --browser-profile work` for a managed browser or `mu agents --profile browser --cdp http://localhost:9222` to connect to an existing one. These options apply to new sessions and survive idle worker restarts. The supervisor keeps CDP addresses in memory because they may contain credentials; the session file records only the host and port. After stopping the supervisor, start a new session with the address.
