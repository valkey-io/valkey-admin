# Allow comments and prose

A line that the check must report ends with the report marker (see the test script).

Prose in backticks is not a command: `-p 8080:8080` publishes the port on all
interfaces, and so does the compose entry `ports: "8080:8080"`, and
`docker pull img && docker run -p 8080:8080 img` in a sentence.

(or `ports: "127.0.0.1:8080:8080"`). Double backticks: ``-p 8080:8080``.

Prose with no backticks is checked: docker run -p 8080:8080 img  <!-- expect: report -->

The comment allows the next command, also on many lines:

```yaml
UserData:
  Fn::Base64: |
    #!/bin/bash
    # All interfaces: the ALB connects to the instance address.
    # The security group accepts the ALB only (published-port-check: allow).
    docker run -d --name valkey-admin \
      -p 8080:8080 \
      valkey/valkey-admin
    docker run -p 8080:8080 valkey/valkey-admin  # expect: report
```

A blank line or another comment between them does not use the comment:

```bash
# Behind the ALB only (published-port-check: allow).

# Another comment.
docker run -p 8080:8080 valkey/valkey-admin
docker run -p 8080:8080 valkey/valkey-admin  # expect: report
```

A line with no command or mapping uses the comment:

```bash
# (published-port-check: allow)
echo one
docker run -p 8080:8080 valkey/valkey-admin  # expect: report
```

The comment on the same line allows only that line:

```bash
docker run -p 8080:8080 valkey/valkey-admin  # ALB only (published-port-check: allow)
docker run -p 8080:8080 valkey/valkey-admin  # expect: report
```

A safe item uses the comment, so the next bad item is reported (review
comment, round 2). The first case has the safe item on the line after the
comment, and no blank line, so only the rule "a safe line uses the comment"
makes the check report the bad item:

```yaml
    ports:
      # Behind a proxy on the host (published-port-check: allow).
      - "127.0.0.1:8080:8080"
      - "8080:8080"  # expect: report
```

```bash
# (published-port-check: allow)
  -p 127.0.0.1:8080:8080
  -p 8080:8080  # expect: report
```

```yaml
# (published-port-check: allow)
    ports: ["127.0.0.1:8080:8080"]
    ports: ["8080:8080"]  # expect: report
```

The comment allows a compose item:

```yaml
    ports:
      # Behind a proxy on the host (published-port-check: allow).
      - "8080:8080"
      - "8080:8080"  # expect: report
```

