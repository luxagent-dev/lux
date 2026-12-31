---
title: How to test an MCP server
summary: Use Lux to catch tools that return a successful response with the wrong data.
description: An MCP server can answer every call and still tell agents the wrong thing. How to find those bugs, with three that Lux found in a real server.
trace:
  before: "POST /nsmf-pdusession/v1/sm-contexts/"
  id: "123"
  after: "/retrieve HTTP/2 200"
  status: "200"
  try: ["123", "abc", "404-b", "600"]
---

An MCP server can answer every call and still be wrong. Agents don't notice. They read the answer, believe it, and act on it.

## Try one

This server reads a line from a 5G network log and says what happened. Change the ID and watch the status.

## Why this happens

The server takes the first number from 100 to 599 in the line and calls it the status. When an ID looks like a status, the ID wins. An agent reading it can tell you that a request failed when it worked.

A test that uses the ID `abc` passes every time. The bug only shows up when you know what the answer should be, and check it.

## Two more from the same server

The server holds the published 5G specifications, so each answer can be checked against the specification itself.

### It names a schema that doesn't exist

Ask it to check a sign-in request and it says which schema it used:

```json wrong="string"
{
  "path": "/ue-authentications",
  "method": "POST",
  "schema_name": "string",
  "valid": false
}
```

The specification names a different one:

```yaml right="AuthenticationInfo"
/ue-authentications:
  post:
    requestBody:
      content:
        application/json:
          schema:
            $ref: "#/components/schemas/AuthenticationInfo"
```

Ask the server for the schema called `string` and it says there is no such thing.

### It accepts a limit of minus one

Search for `AMF` with a limit of 20 and there are ten results. With a limit of -1, there are nine:

```json wrong="9"
{
  "ok": true,
  "query": "AMF",
  "total": 9
}
```

Nothing says a result is missing. An agent that sends a bad limit should get an error, not a shorter list.

## How to test yours

You can do this without Lux.

1. **Find the truth first.** For each tool, find something that isn't the tool: the database, the file, the API behind it, or the specification.
2. **Compare the answer, not the shape.** A valid response with the wrong number in it passes most tests.
3. **Use values that look like something else.** Try an ID that looks like a status, a name that looks like a date, and text that contains a quote.
4. **Send bad input.** Try a negative limit, an empty string, a missing field, and an ID that doesn't exist. Each should return an error that says what to change.
5. **Follow one answer into the next call.** If one tool returns a name, another tool should accept it.
6. **Check the edges of a list.** Ask for one item, for more than there are, and for the page after the last.

## Ask Lux to do it

Connect Lux to [Claude Code or Codex](/guides/claude-code-and-codex), then send this.

```text
Use Lux to test my MCP server at <address>. For each tool, check its answers against <the database, API, or specification behind it>. Look for answers that are valid but wrong, and for bad input that is accepted. Only call tools that read data. Show me the settings and cost limit before you start.
```

## How we ran this one

The server is [3gpp-mcp-5g](https://github.com/gholtzap/3gpp-mcp-5g), which belongs to the person who makes Lux. On 24 December 2026, Lux tested it on our computer with GPT-5.6 Terra. It made 61 calls in four minutes and reported three bugs.

Lux did not save the report, because one bug pointed at evidence from the wrong tool. So we took the three bugs from the agent's own notes and made every call again on a fresh copy of the server. All three happened again.
