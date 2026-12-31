---
title: Key Browser
description: Browse, search, and manage keys in your Valkey cluster
---

The Key Browser provides a powerful interface for exploring and managing keys stored in your Valkey cluster.

## Overview

Navigate through your keyspace with an intuitive interface that supports filtering, searching, and adding.

![Key Browser Interface](../../../assets/key_browser.png)

## Key Features

### Browsing Keys

- **Tree View**: Navigate keys organized by namespace separators (`:`)
- **Pagination**: Handle large keyspaces efficiently

### Search and Filter

#### Pattern Matching

Use Redis/Valkey pattern matching syntax:
```
user:*          # All keys starting with "user:"
*:session       # All keys ending with ":session"
user:*:cache    # Keys matching the pattern
```

#### Type Filtering

Filter keys by data type:
- **String**: Simple key-value pairs
- **Hash**: Field-value maps
- **List**: Ordered collections
- **Set**: Unordered unique collections
- **Sorted Set**: Scored, ordered sets
- **Stream**: Append-only logs
- **JSON**: ReJSON-style document values (requires the JSON module)

## Key Operations

### Viewing Keys

#### String Values
View string values with syntax highlighting for JSON, XML, and other formats.

#### Hash Fields
Display fields and values in a paginated table format.

#### List Elements
Browse list elements with pagination.

#### Set Members
View members of a set with pagination.

#### Sorted Set Entries
Display entries with their scores, paginated for large collections.

Hash, list, set and sorted set keys load their first 50 elements when opened. Use **Load more** at the bottom of the table to fetch the next page; the footer shows how many elements are loaded out of the total. Because only a page is loaded at a time, these keys are not subject to `KEY_VALUE_SIZE_LIMIT_BYTES`, and the browser does not block on keys with millions of members. Saving an edit keeps the elements you have already loaded.

#### Binary Data

Valkey values are binary-safe, so a string value, hash field or value, list element, set member, sorted set member, or stream field or value may not be valid UTF-8. The Key Browser shows these escaped, with printable ASCII as-is and every other byte as `\xNN` (for example `\x80\x81field`). A notice above the value says how much of the key is binary, for example "2 of 5 fields contain binary data, shown escaped (`\xNN`) and read-only".

- **Strings**: the value is escaped and the edit button is disabled.
- **Collections**: only the binary parts are escaped and marked with a **binary** badge. They are read-only, while text elements in the same key stay editable and you can still add new elements. In a hash, the badge goes on the field name or the value, whichever is binary; a text field holding a binary value can still be deleted. In a stream, the badge goes on each binary field name or value.
- **Saving**: only fields and elements you changed are sent. The server checks that a hash field or list element still holds text before overwriting it, so data that became binary after the key was loaded is never replaced with escaped text.

To change binary data, use a client that can send raw bytes, such as `valkey-cli`.

### Editing Keys

- **Update Value**: Modify existing key values
- **Add Fields**: Insert new hash fields or list elements

#### Saving List Edits

List edits address elements by index. When you save, the server reads the element at each index that you edited or deleted, and compares it with the value that the editor showed when you clicked **Edit**. The server saves nothing and shows "The list changed after it was loaded", with the indexes, in these cases:

- an element that you edited or deleted holds a different value
- an element that you deleted holds binary data
- an element that you edited or deleted no longer exists, because the list got shorter

If an element that you edited now holds binary data, the server saves nothing and shows "Elements at index … hold binary data and cannot be edited as text".

In both cases, reload the key and edit it again. Changes to elements that you did not edit or delete do not stop the save.

The check compares values, not rows. If another client adds or removes elements before an index, and the element that moves to that index has the same value, the save goes through. For example, you load `[a, a, b]` and delete index 1, and another client pushes `a` to the head. Index 1 still holds `a`, so the server deletes it.

A refresh during an edit does not change the rows that you edit or the values that the save sends. The editor keeps the elements from the time you clicked **Edit**. If the refreshed key list does not include the key, the details panel closes and the edit is lost. This occurs when you found the key with a search and the refresh scan does not reach it, or when another client deleted the key.

When the checks pass, the server writes the edits, the deletes and the new elements in one `MULTI` transaction. A change by another client in the short time between the checks and the transaction is not detected.

#### Line Breaks and Raw Mode in String Values

Saving a string value keeps its line breaks. If you save without changing anything, nothing is written to the key. In normal editing, line breaks you type or paste use the value's line break style; Raw editing keeps pasted line breaks as they are (see below).

When a value uses CRLF (`\r\n`) or CR (`\r`) line breaks, the header shows **Line breaks: CRLF** or **Line breaks: CR**, and new lines you add use the same style. A value that uses more than one style shows **Line breaks: mixed**.

Turn on **Raw** to see the value with `valkey-cli` style escapes: `\n`, `\r\n` and `\r` for line breaks, `\t` for tabs, `\\` for a backslash, and `\xHH` for other control characters such as NUL (`\x00`). A curated set of invisible Unicode characters — for example a byte order mark (`\u{feff}`), zero-width spaces and joiners (`\u{200b}`, `\u{200d}`), bidi formatting marks, and tag characters — is shown as `\u{...}` escapes with the character's code point in hex. Other text, including other non-ASCII characters, is shown as-is.

When a string value contains hidden control characters or invisible Unicode characters, the header shows a **Hidden characters** indicator. Turn on **Raw** to see those characters as `\xHH` and `\u{...}` escapes instead of not seeing them at all.

Editing in Raw mode works on the escaped text:

- Pressing **Enter** inserts the value's line break style as an escape, for example `\r\n`. Values with mixed line breaks use `\n`. To add a different line break, type its escape.
- Pasted text is read as Raw text, so escapes such as `\r\n` in it are kept as escapes. Line breaks in pasted text are kept as pasted, so pasting LF text into a CRLF value inserts `\n`, not `\r\n`. Tabs, other control characters, and invisible Unicode characters are converted to their escapes, such as `\t` and `\u{200b}`. A pasted backslash starts an escape, so pasting `C:\temp` inserts a tab; paste `C:\\temp` to keep the backslash.
- A backslash directly before a line break, control character, or invisible Unicode character can't start an escape, so it's kept as a literal backslash (`\\`). For example, typing `\` and pressing **Enter** inserts `\\\n`: the backslash, then the line break.
- `\n`, `\r`, `\t`, `\a`, `\b`, `\\`, `\"`, `\xHH` and `\u{...}` are the supported escapes. `\u{...}` takes 1 to 6 hex digits and must be a valid Unicode code point, so `\u{d800}` and `\u{110000}` are errors. Any other escape, or `\x` without two hex digits, is also an error and **Save** is disabled until you fix it.
- Escapes that produce bytes that aren't valid UTF-8 (for example `\xff`) can't be saved yet.

Values with mixed line breaks always open in Raw mode when edited, so every line break is saved exactly as stored. Values with hidden characters do the same, so invisible characters aren't accidentally deleted while editing. Turn Raw on or off before you start editing; it can't be switched while editing.

## Key Details Panel

Click any key to view detailed information:

- **Name**: Key Name
- **Type**: Data structure type
- **Size**: Actual size in bytes
- **TTL**: Time to live (if set)

### Value Viewer

- **Raw View**: Display raw value for String types, with **Raw** showing line breaks, control characters, and invisible Unicode characters as escapes
- **Table View**: Hash, List, Set, Stream, and Zset types
- **Json View**: JSON data

## Switching Databases

Each `(host, port, db)` triple maps to its own client connection on the server, so the Key Browser is always scoped to the database you connected to. Switching to a different `db` opens a new client side-by-side with the existing one rather than issuing `SELECT` against an existing client, so operations like `KEYS`, `SET`, and `DEL` against one database never affect keys in another database on the same node. For cluster connections this only applies when the Valkey server is at version `9.0.0` or higher; earlier cluster servers always operate on `db` `0` and a non-zero `db` is rejected at connect time.

## Next Steps

- Execute commands with the [Send Command interface](/features/send-command/)
- Monitor key access with [Activity](/features/activity/)
- Visualize data distribution in [Cluster Topology](/features/cluster-topology/)
