# Changelog

## Unreleased

- macOS gets the tray helper that Linux has: an icon in the menu bar with
  the number of sessions that wait for you beside it and the same menu
  ("Open", "Mark as read", "Mark all as read"), and a system notification
  when a session finishes work, whose click opens the session in the
  window of its folder and brings VS Code in front of the application
  you were in. So far macOS showed a VS Code message, which is
  not seen while VS Code is in the background. macOS asks once whether
  "Agent Sessions" may show notifications; a click on a notification
  still in Notification Center after VS Code was closed starts VS Code
  and opens the session. Needs macOS 11 or newer; the helper is signed
  without an Apple developer certificate.
- A notification the system does not show now comes as a VS Code message
  instead of getting lost: the tray helper tells the window what became
  of each one. This covers notifications turned off for "Agent Sessions"
  in the macOS settings, where the Agent Sessions output then says where
  to turn them on, and a Linux desktop without a notification service.
- A session is announced once and then stays quiet until you read it or
  send it a new prompt. So far every turn it finished brought another
  notification, so a session that a background task kept starting again
  sent them in a row, also at night. It still counts in the badge and in
  the tray menu. Reading is opening the session, "Mark as read", or having
  its tab in front in the focused window, now also while the session
  works. A prompt counts wherever you type it: in a tab, in the Claude
  Code or Codex sidebar, in a window on another machine. For a session on
  a remote machine this needs the daemon of this version there: run
  "Prepare Machine" again; until then only reading counts.
- A system notification about a session takes the place of the earlier one
  about the same session, so the notification list of the system holds at
  most one per session.
- "Agent Sessions: Send Test Notification" sends one notification the way
  a real one goes and writes to the Agent Sessions output what became of
  it and where the log of the tray helper is.
- The tray helper keeps a log, `tray.log` next to its socket: its build,
  the system it runs on, the windows that connect, every notification
  with what the system answered, and every click with where it went.
- After an update the windows replace a running tray helper of an older
  build instead of leaving it until the last window is closed. A helper
  of version 0.4.x cannot be told to quit and has to be ended by hand
  once.

## 0.4.2 - 2026-11-23

- A session run outside VS Code, in the `claude` or `codex` command line
  in any terminal, no longer waits for you in VS Code: it is left out of
  the badge, the tray menu and the notifications, and only shows unread in
  the view. A Claude Code session is told by the client that wrote its
  last message, or that runs it now; a Codex session by the process that
  has it open, or else by the client that started it.
- The folder shown first in the view is the first folder of the window,
  where Claude Code and Codex start its sessions, not the folder of the
  `.code-workspace` file. With the file outside its folders, "New
  Session…" on that row opened another VS Code window on the file's
  folder instead of starting the session in this one.
- A fork of a Claude Code session that was moved to another folder opens
  in the window it runs in. Claude Code gives the fork the folder the
  session was started in, so a click on its notification opened a new VS
  Code window on that folder, or an empty Claude Code tab in the window
  that had it open.

## 0.4.1 - 2026-11-17

- A Codex session that the Codex plugin of this window keeps loaded can
  now be deleted: "Reload Window and Delete" closes its tabs, reloads the
  window and deletes the session right after, warning first about running
  sessions the reload would stop. Codex lets a session go only when its
  window reloads, or about 3 hours after its last tab is closed, so the
  former advice to close it in Codex did not help. A session held by
  another window is refused with that window's name.

## 0.4.0 - 2026-11-17

- Hidden, pinned and read marks are saved independently across VS Code
  windows, so an update in one window cannot erase unrelated marks from
  another. Existing marks are migrated automatically. A storage failure
  is reported in the window and in the Agent Sessions output.
- Pinned sessions stay on top, followed by running sessions and then the
  rest; each group is sorted by its latest update, so a fresh reply moves
  its session above older activity.
- Each new Codex panel opens in a tab of its own instead of reusing an
  open conversation. Codex 26.1021.22027, which has a reported UI startup
  bug, gets a one-time warning with a link to the upstream issue.
- A click on a notification or in the tray menu no longer ends with "this
  session is not in the list of this window" when the last focused window
  is a Remote-SSH one. The tray helper now hands the click to a local
  window, which opens the session and brings its window to the front,
  instead of opening a vscode:// link that VS Code gives to the last
  focused window.
- "Connect Automatically" and "Don't Connect Automatically" in the context
  menu of a remote machine set whether it connects on startup and after a
  dropped connection, which so far took editing `machines.json`. Turning it
  on also connects the machine now.
- A click on the notification of a Codex session started in a new Codex
  tab brings that tab forward instead of opening the session in another
  one, and viewing the tab marks the session read. Codex does not say
  which thread such a tab shows, so the thread is tied to the tab that
  was in front in the focused window when it was created.
- A click on the notification of a Codex session goes to the window open
  on the session's folder, as it does for Claude Code, unless the window
  that got the click already shows the session. With no window on the
  folder the session opens where it was clicked.

## 0.3.0 - 2026-10-26

- The sessions view now lives in the Explorer, under the files of the
  workspace, as the "Agent Sessions" section; the separate activity bar
  icon is gone and the badge with the waiting sessions is shown on the
  Explorer icon. The section can still be dragged elsewhere. If you had
  dragged the "Folders" view into the old Agent Sessions container, run
  "View: Reset View Locations" to get the standard layout back.
- Each session in the tray menu is now a submenu with "Open" and "Mark as
  read", the latter clearing it without opening it, and "Mark all as read"
  under the list clears every waiting session at once.
- A Claude Code session of a folder that is not the first one of a
  multi-root workspace no longer opens as an empty conversation in that
  window. Claude Code runs in the first folder only, so such a session now
  gets the "Open Folder in New Window" / "Resume in Terminal" offer, and a
  notification or tray click opens it in a window whose first folder is
  the session folder, or a new one. "New Session…" on such a folder also
  starts in a new window on it.

## 0.2.0 - 2026-10-09

- Sessions that finished work and wait for the user are counted on the
  Agent Sessions icon in the activity bar and announced once each: on Linux
  with a system notification from a new tray helper, whose icon lists those
  sessions and gets a dot while any wait; elsewhere with a VS Code message
  with an "Open" button. Several sessions that finish at once are summed up
  in one notification. The tray helper is used only in local windows, not in
  Remote-SSH ones. Settings `agentSessions.notifications` and
  `agentSessions.tray` turn them off. A click in the tray menu or on a
  notification opens a Claude Code session in the window that has its folder
  open, bringing that window to the front, or in a new window on the folder
  when none has it.
- The folder of the window's workspace stays in the tree, first, even with
  no sessions, with all its sessions hidden or with the folder hidden: the
  folder of the `.code-workspace` file, or the single open folder. The
  other folders of a multi-root workspace show only with a shown session.
- "Only the workspace open in this window" is on in a newly opened
  workspace.
- Claude Code sessions can be moved to another folder of their machine:
  drag one or several onto a folder in the tree, or pick "Move to <folder>"
  in the message shown when opening a session that belongs to another
  folder than the window's. The session file is moved the way Claude Code
  moves it when the working directory of a session changes, so Claude Code
  finds and continues the session in the new folder. A session open in
  Claude Code is not moved. The daemon protocol is now version 5; a running
  older daemon is replaced.
- Codex sessions can be dragged to another folder as well. Codex records
  the new working directory itself, through `thread/resume` of `codex
  app-server`; a session that is running or open in Codex is not moved.
- A Codex session shows under the folder it last worked in: the working
  directory is taken from the last settings or turn record of the session
  file, not only from its first line.

## 0.1.4 - 2026-10-02

- The tooltip of a session shows its full title, the start of the first
  prompt and the time of the last update instead of the pid, folder and id.
- Sessions in a folder are ordered by creation time, newest first, pinned
  ones above the rest. A running or updated session no longer moves.
- The "Add Machine" button in the view header shows a remote-machine icon
  instead of a plus.
- Sessions can be pinned: the pin button on a session, or "Pin Session" in
  its context menu, keeps it at the top of its folder and adds a pin to its
  icon.
- A session under the pointer gets a hide button to the left of the pin; on
  a hidden session the same button unhides it.
- Sessions can be renamed: the pencil button on a session, to the left of
  the hide button, "Rename Session…" in its context menu, or F2. The name is
  written by the agent itself (the Agent SDK for Claude Code, `codex
  app-server` for Codex), so Claude Code and Codex show it too. The daemon
  protocol is now version 4; a running older daemon is replaced.
- A Claude Code session renamed while its tab is open is still marked read
  when the tab is viewed. The tab keeps its old label, so it is no longer
  matched by title alone: the sessions this window runs are known by their
  ids, and a tab whose label names none of them is the one left over.
- "New Session…" in a folder's context menu, or the plus button on the
  folder, starts a Claude Code or Codex session in that folder, opening a
  window on it when needed.
- A session whose tab is active in the focused window counts as read: work
  that finishes while you watch it, or that you return to by clicking its
  tab, no longer leaves it marked unread.

## 0.1.3 - 2026-09-29

- Folder context menu: mark the sessions of a folder read or unread, delete
  them, or hide the folder as a whole, independently of hiding its sessions.

## 0.1.2 - 2026-09-29

- Opening a session whose agent extension is missing installs it on request
  and then opens the session, instead of stopping after the install.

## 0.1.1 - 2026-09-29

- Remote sessions open in a Remote-SSH window on their folder. The daemon
  protocol is now 3; run Prepare Machine on remote machines after updating.
- The hand-over of a Claude session to a window on its folder goes through a
  file on the machine holding the session instead of VS Code's global state.

## 0.1.0 - 2026-09-29

First release.

- Claude Code and Codex sessions from the local machine in one tree, grouped
  by machine and project, with agent icons and relative activity times.
- Live status: running sessions get a green dot; long-silent Codex turns are
  not shown as running.
- Unread marks for sessions that finished work since you last opened them;
  opening a session in Claude Code or Codex does not count as activity.
- Open a session in the native plugin on double click (single click is a
  setting); "Resume in Terminal" prepares the CLI command.
- Hide, unhide, mark read or unread, copy the id, delete permanently; the
  hide, delete and mark-as-read commands apply to a multi-selection.
- Filter by agent, by the workspace open in the window, and by remote
  machines.
- Remote machines over ssh: hosts from `~/.ssh/config`, one-command
  preparation that installs the daemon and, when needed, Node 22.
- One shared local daemon per machine over a unix socket, restarted
  automatically after an extension update.
