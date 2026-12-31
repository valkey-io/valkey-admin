---
title: Send Command
description: Execute Valkey commands directly with an interactive terminal
---

The Send Command interface provides a powerful terminal-like environment for executing Valkey commands directly against your cluster.

## Overview

Execute any Valkey command with syntax highlighting and command history.

### Cluster connections

**Send Command** in the sidebar sends each command with no node route: Valkey Admin sends a key command to the node that serves the key's slot, and a keyless command to one node.

**Terminal** on a node row of the [Cluster Topology](/features/cluster-topology/) opens Send Command on that node. A keyless command such as `INFO`, `CONFIG GET`, `DBSIZE` or `SCAN` runs on that node. A key command still goes to the node that serves the key's slot. Each node page keeps its own command history.

![Send Command interface](../../../assets/command.png)

## Basic Usage

### Executing Commands

Type commands exactly as you would in `valkey-cli`:

```
GET mykey
SET mykey "Hello World"
HGETALL user:1001
LPUSH mylist "item1" "item2"
```

Press `Enter` to execute. Results are displayed below the command input.
Replies that contain invalid UTF-8 use byte escapes such as `\xff`, including values returned from commands that remove them.

Use quotes for arguments that contain spaces, quotes, or special characters:

```
SET "my key" "Hello World"
DEL "user:o'neil"
SET k 'it\'s'
SET k "line1\nline2"
SET p 'C:\tmp'
```

Inside double quotes, `\n`, `\t` and `\xHH` are escapes, so `"line1\nline2"` is stored as two lines. Inside single quotes, backslashes are kept as typed, so `SET p` stores `C:\tmp`.

If the quotes are unbalanced, as in `DEL user:o'neil`, the command is rejected with `Invalid argument(s)` and nothing runs.

### Command Autocomplete

As you type, Valkey Admin suggests matching commands from a built-in list of 396 Valkey commands. Select a suggestion to auto-complete the command name, then continue typing your arguments.

### Restricted Commands

Some commands are restricted to prevent accidental server disruption.

**Blocked commands** — cannot be executed through Send Command on standalone or cluster connections. Send Command uses the connection that the other views of the connection (Key Browser, dashboard, MCP) also use, so a command that changes the state of that connection is blocked:

| Command | Reason |
|---------|--------|
| `SELECT` | Changes the selected database on the shared connection |
| `AUTH` | Changes authentication on the shared connection |
| `HELLO` | Can change the protocol, authentication, and name of the shared connection |
| `RESET` | Resets the shared connection's state |
| `QUIT` | Closes the shared connection |
| `MULTI`, `EXEC`, `DISCARD`, `WATCH`, `UNWATCH` | Change the transaction state of the shared connection. After `MULTI`, the commands of the other views are queued. |
| `BLPOP`, `BRPOP`, `BRPOPLPUSH`, `BLMOVE`, `BLMPOP`, `BZPOPMIN`, `BZPOPMAX`, `BZMPOP`, `WAIT`, `WAITAOF` | Can block the shared connection. The other views wait, time out, and reconnect. |
| `SUBSCRIBE`, `PSUBSCRIBE`, `SSUBSCRIBE`, `MONITOR`, `CLIENT REPLY` | Put the shared connection in a mode that the other views cannot use |
| `CLIENT SETNAME`, `CLIENT SETINFO` | Change the name of the shared connection, which the [collector access check](/configuration/collectors/#access-check) uses |
| `READONLY`, `READWRITE` | Change how the shared connection reads from replicas |
| `CLIENT TRACKING`, `CLIENT NO-EVICT` | Change the mode of the shared connection |
| `SHUTDOWN` | Stops the server and cannot be undone remotely |
| `DEBUG` | Can cause crashes or data corruption |
| `FLUSHALL` | Deletes all keys in all databases |
| `FLUSHDB` | Deletes all keys in the current database |

`XREAD` and `XREADGROUP` with `BLOCK` are not blocked yet. They also block the shared connection until data arrives or the timeout ends, so use a short timeout or no `BLOCK`.

**Confirmation-required commands** — prompt for confirmation before executing:

| Command | Reason |
|---------|--------|
| `KEYS` | Can block the server when many keys exist |
| `CONFIG RESETSTAT` | Resets all server statistics |
| `CONFIG REWRITE` | Overwrites the server configuration file |
| `SLAVEOF` | Changes replication topology |
| `REPLICAOF` | Changes replication topology |
| `CLUSTER RESET` | Resets cluster state and may cause data loss |

## Features

### Response View

Commands are highlighted for better readability:
- **Search**: Search command response 
- **Copy**: Copy command response
- **Round-trip time**: Displays the command execution duration measured as the round-trip time from the server to Valkey (including network and wait time). This differs from the slow log, which reports execution time inside Valkey.
- **Values**: White
- **Keys**: Gray

### Command History

Navigate through previously executed commands:
- **Search**: Search previously executed commands
- **Copy**: Copy command
- **Run**: Run the command again
- **Compare**: Compare the results two commands
- **Duration**: Shows each past command's round-trip time

## Next Steps

- Browse keys with the [Key Browser](/features/key-browser/)
- Monitor command performance in [Activity](/features/activity/)
- Understand cluster layout in [Cluster Topology](/features/cluster-topology/)
